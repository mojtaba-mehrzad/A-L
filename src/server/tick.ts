// Simulation scheduler: bounded, ordered tick pipeline + world operations (pause/resume/controls).
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { AppError, addMinutes, emit, mutate, plain, runCtx, type Tx, type W } from "./core";
import { completeProduction } from "./economy";
import { runPayroll } from "./employment";
import { finalizeCase } from "./civic";
import { advanceElection, collectRent } from "./society";
import { consolidateMemories } from "./memory";
import { autonomousExecution, buildObservation, citizenTurn } from "./actions";
import type { InvokeOpts } from "./gateway";

export const DEFAULT_MINUTES_PER_TICK = 60;
export const MAX_TICK_MINUTES = 10080;
type Step = { step: string; ms: number; detail?: unknown };

async function runScheduled(tx: Tx, w: W, limit: number) {
  const due = await tx.select().from(s.scheduledEvents).where(and(eq(s.scheduledEvents.worldId, w.id), eq(s.scheduledEvents.status, "pending"), lte(s.scheduledEvents.dueAt, w.simulatedAt)))
    .orderBy(asc(s.scheduledEvents.dueAt), asc(s.scheduledEvents.id)).limit(limit).for("update", { skipLocked: true });
  let done = 0, failed = 0;
  for (const e of due) {
    const p = e.payload as Record<string, string>;
    try {
      await tx.transaction(async (sp) => {
        switch (e.kind) {
          case "production.complete": await completeProduction(sp, w, p.orderId); break;
          case "case.finalize": await finalizeCase(sp, w, p.adjudicationId); break;
          case "election.phase": await advanceElection(sp, w, p.electionId, p.phase); break;
          case "world.announcement": await emit(sp, w, { type: "world.announcement", actorType: "system", payload: { text: p.text } }); break;
          default: throw new AppError("UNKNOWN_SCHEDULED_KIND", `Unknown scheduled kind ${e.kind}`);
        }
      });
      await tx.update(s.scheduledEvents).set({ status: "done", processedTick: w.tickNo }).where(eq(s.scheduledEvents.id, e.id)); done++;
    } catch (err) {
      await tx.update(s.scheduledEvents).set({ status: "failed", processedTick: w.tickNo, error: String((err as Error).message).slice(0, 300) }).where(eq(s.scheduledEvents.id, e.id)); failed++;
    }
  }
  return { due: due.length, done, failed };
}

function activityFor(at: Date, employed: boolean, studying: boolean): string {
  const h = at.getUTCHours(), dow = at.getUTCDay();
  if (h >= 22 || h < 6) return "sleeping";
  if (employed && dow >= 1 && dow <= 5 && h >= 9 && h < 17) return "working";
  if (studying && h >= 18 && h < 20) return "studying";
  return h < 9 ? "morning_routine" : "leisure";
}

export type TickOpts = { minutes?: number; key?: string; runTurns?: boolean; fetchImpl?: InvokeOpts["fetchImpl"] };
export async function tick(worldId: string, o: TickOpts = {}) {
  const res = await mutate(worldId, { key: o.key, scope: "tick", request: { minutes: o.minutes ?? null, runTurns: !!o.runTurns } }, async (tx, w) => {
    const t0 = Date.now();
    const steps: Step[] = [];
    const time = async <T,>(name: string, fn: () => Promise<T>) => { const a = Date.now(); const r = await fn(); steps.push({ step: name, ms: Date.now() - a, detail: plain(r) }); return r; };
    const [bud] = await tx.select().from(s.budgetPolicies).where(eq(s.budgetPolicies.worldId, w.id));
    const lim = bud ?? { tickTimeBudgetMs: 5000, maxCitizensPerTick: 50, maxActionsPerTick: 20, maxActionsPerCitizenPerTick: 2, maxCallsPerTick: 3 };
    const minutes = o.minutes ?? Number((w.config as { minutesPerTick?: number }).minutesPerTick ?? DEFAULT_MINUTES_PER_TICK);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_TICK_MINUTES) throw new AppError("INVALID_TICK_MINUTES", `minutes must be 1..${MAX_TICK_MINUTES}`, 422);
    const from = w.simulatedAt;
    // 1-2. world lock validated by mutate(); advance simulated time (only here).
    await time("advance_time", async () => {
      w.simulatedAt = addMinutes(w.simulatedAt, minutes); w.tickNo += 1;
      await tx.update(s.worlds).set({ simulatedAt: w.simulatedAt, tickNo: w.tickNo }).where(eq(s.worlds.id, w.id));
      return { from: from.toISOString(), to: w.simulatedAt.toISOString(), minutes };
    });
    const [run] = await tx.insert(s.tickRuns).values({ worldId: w.id, tickNo: w.tickNo, fromSimulatedAt: from, toSimulatedAt: w.simulatedAt }).returning();
    // 3. scheduled world events (claimed with SKIP LOCKED + row status: a scheduled effect can never be processed twice)
    const sched = await time("scheduled_events", () => runScheduled(tx, w, 200));
    // 4. recurring obligations: payroll and rent (ledger-backed)
    const payroll = await time("payroll", () => runPayroll(tx, w, { limit: 100 }));
    const rent = await time("rent", () => collectRent(tx, w, 50));
    // 5. bounded citizen set (rotating): activity, observations, memory consolidation
    const sel = await tx.select().from(s.citizens).where(and(eq(s.citizens.worldId, w.id), eq(s.citizens.status, "active")))
      .orderBy(asc(s.citizens.lastObservedTick), asc(s.citizens.id)).limit(lim.maxCitizensPerTick);
    const ids = sel.map((c) => c.id);
    const emp = ids.length ? await tx.select({ id: s.employmentContracts.citizenId }).from(s.employmentContracts).where(and(inArray(s.employmentContracts.citizenId, ids), eq(s.employmentContracts.status, "active"))) : [];
    const enr = ids.length ? await tx.select({ id: s.enrollments.citizenId }).from(s.enrollments).where(and(inArray(s.enrollments.citizenId, ids), eq(s.enrollments.status, "enrolled"))) : [];
    await time("citizen_activity", async () => {
      let changed = 0;
      for (const c of sel) {
        const a = activityFor(w.simulatedAt, emp.some((x) => x.id === c.id), enr.some((x) => x.id === c.id));
        if (a !== c.activity) { await tx.update(s.citizens).set({ activity: a, activitySince: w.simulatedAt }).where(eq(s.citizens.id, c.id)); changed++; }
      }
      return { citizens: sel.length, changed };
    });
    const over = () => Date.now() - t0 > lim.tickTimeBudgetMs;
    await time("observations", async () => {
      if (over()) return { skipped: "time budget exceeded" };
      let n = 0;
      for (const c of sel) { if (over()) break; const content = await buildObservation(tx, w.id, c.id); await tx.insert(s.citizenObservations).values({ worldId: w.id, citizenId: c.id, tickNo: w.tickNo, simulatedAt: w.simulatedAt, content }); await tx.update(s.citizens).set({ lastObservedTick: w.tickNo }).where(eq(s.citizens.id, c.id)); n++; }
      for (const c of sel.slice(n)) await tx.update(s.citizens).set({ lastObservedTick: w.tickNo }).where(eq(s.citizens.id, c.id)); // rotate fairly even when truncated
      return { generated: n };
    });
    await time("memory_consolidation", async () => {
      if (over()) return { skipped: "time budget exceeded" };
      let n = 0; for (const c of sel) { if (over()) break; if (await consolidateMemories(tx, w, c.id, { olderThanHours: 24, minCount: 5 })) n++; } return { consolidated: n };
    });
    // 6. bounded autonomous execution of whitelisted proposals
    const auto = await time("autonomous_execution", () => autonomousExecution(tx, w, { maxActions: lim.maxActionsPerTick, perCitizen: lim.maxActionsPerCitizenPerTick }));
    const summary = { tickNo: w.tickNo, minutes, simulatedAt: w.simulatedAt.toISOString(), scheduled: sched, payroll, rent, autonomy: auto, citizensProcessed: sel.length, modelCalls: 0 };
    const ev = await emit(tx, w, { type: "world.tick", actorType: "system", payload: summary });
    await tx.update(s.tickRuns).set({ steps, summary, finishedAt: new Date() }).where(eq(s.tickRuns.id, run.id));
    return { ...summary, tickRunId: run.id, eventId: ev.id, steps, turns: [] as unknown[] };
  });
  if (res.idempotentReplay || !o.runTurns) return res;
  // 7. Model turns happen AFTER commit and OUTSIDE the world lock (no network inside a transaction). Strictly bounded.
  const [w] = await db.select().from(s.worlds).where(eq(s.worlds.id, worldId));
  const [bud] = await db.select().from(s.budgetPolicies).where(eq(s.budgetPolicies.worldId, worldId));
  const turns: unknown[] = [];
  if (w.inferenceEnabled && w.status === "running") {
    const cands = await db.select({ c: s.citizens }).from(s.citizens).innerJoin(s.citizenDeployments, and(eq(s.citizenDeployments.citizenId, s.citizens.id), eq(s.citizenDeployments.status, "active")))
      .where(and(eq(s.citizens.worldId, worldId), eq(s.citizens.status, "active"), eq(s.citizens.enabled, true), inArray(s.citizens.autonomyMode, ["operator_approved", "limited_autonomous"]))).orderBy(asc(s.citizens.lastObservedTick), asc(s.citizens.id)).limit(bud?.maxCallsPerTick ?? 3);
    for (const { c } of cands) {
      try { turns.push({ citizenId: c.id, ...(await runCtx({ actorType: "system", source: "tick" }, () => citizenTurn(worldId, c.id, { fetchImpl: o.fetchImpl }))) }); }
      catch (e) { turns.push({ citizenId: c.id, error: e instanceof AppError ? { code: e.code, message: e.message } : { code: "UNEXPECTED" } }); }
    }
  }
  return { ...res, turns, modelCalls: turns.length };
}

// ───────── world operations (Architect; permitted while paused) ─────────
export async function pauseWorld(tx: Tx, w: W, reason: string) {
  if (w.status === "paused") return { status: "paused", unchanged: true };
  await tx.update(s.worlds).set({ status: "paused" }).where(eq(s.worlds.id, w.id)); w.status = "paused";
  await emit(tx, w, { type: "world.paused", actorType: "architect", payload: { reason } });
  return { status: "paused" };
}
export async function resumeWorld(tx: Tx, w: W, reason: string) {
  if (w.status === "running") return { status: "running", unchanged: true };
  await tx.update(s.worlds).set({ status: "running" }).where(eq(s.worlds.id, w.id)); w.status = "running";
  await emit(tx, w, { type: "world.resumed", actorType: "architect", payload: { reason } });
  return { status: "running" };
}
export async function setWorldFlags(tx: Tx, w: W, f: { inferenceEnabled?: boolean; autonomyEnabled?: boolean }) {
  await tx.update(s.worlds).set(f).where(eq(s.worlds.id, w.id));
  const ev = await emit(tx, w, { type: "world.flags_changed", actorType: "architect", visibility: "restricted", payload: f });
  return { ...f, eventId: ev.id };
}
export async function patchBudget(tx: Tx, w: W, p: Partial<{ paidEnabled: boolean; dailyCostCapMicros: number; maxCallsPerTick: number; maxCallsPerDay: number; maxActionsPerTick: number; maxCitizensPerTick: number; maxActionsPerCitizenPerTick: number; tickTimeBudgetMs: number }>) {
  const [b] = await tx.update(s.budgetPolicies).set({ ...p, updatedAt: new Date() }).where(eq(s.budgetPolicies.worldId, w.id)).returning();
  const ev = await emit(tx, w, { type: "budget.updated", actorType: "architect", visibility: "restricted", payload: p });
  return { budget: b, eventId: ev.id };
}
export async function setCitizenControls(tx: Tx, w: W, i: { citizenId: string; status?: "active" | "suspended" | "inactive"; enabled?: boolean; autonomyMode?: "manual" | "operator_approved" | "limited_autonomous"; reason: string }) {
  const [c] = await tx.update(s.citizens).set({ ...(i.status ? { status: i.status } : {}), ...(i.enabled !== undefined ? { enabled: i.enabled } : {}), ...(i.autonomyMode ? { autonomyMode: i.autonomyMode } : {}) }).where(and(eq(s.citizens.id, i.citizenId), eq(s.citizens.worldId, w.id))).returning();
  if (!c) throw new AppError("CITIZEN_NOT_FOUND", "Citizen not found", 404);
  const ev = await emit(tx, w, { type: "citizen.controls_changed", actorType: "architect", payload: { citizenId: c.id, status: i.status, enabled: i.enabled, autonomyMode: i.autonomyMode, reason: i.reason } });
  return { citizenId: c.id, eventId: ev.id };
}
export async function scheduleAnnouncement(tx: Tx, w: W, i: { text: string; inMinutes: number }) {
  const due = addMinutes(w.simulatedAt, i.inMinutes);
  await tx.insert(s.scheduledEvents).values({ worldId: w.id, dueAt: due, kind: "world.announcement", payload: { text: i.text }, dedupeKey: `announce:${due.getTime()}:${i.text.slice(0, 40)}` });
  return { dueAt: due.toISOString() };
}
