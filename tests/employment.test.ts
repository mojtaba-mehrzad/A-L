import { describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { api, business, db, errCode, freshWorld, product, run, s, walletBal } from "./helpers";
import { applyForJob, assess, decideApplication, endContract, enroll, postOpening, setLeave, study } from "@/server/employment";
import { payExpense, purchase } from "@/server/economy";
import { reconcileLedger } from "@/server/integrity";
import { tick } from "@/server/tick";
import { runCtx } from "@/server/core";

const T = (worldId: string, minutes: number) => runCtx({ actorType: "architect" }, () => tick(worldId, { minutes }));
async function setup() {
  const w = await freshWorld(12); const bakery = await business(w.worldId, "daily-loaf");
  const applicant = w.one("resident");
  return { w, bakery, applicant };
}
const open = (worldId: string, bakeryId: string, extra: object = {}) => run(worldId, (tx, wl) => postOpening(tx, wl, { employerType: "business", employerId: bakeryId, title: "Test job", salaryMinor: 1500, payFrequencyDays: 7, ...extra }));
const hire = async (worldId: string, openingId: string, citizenId: string, decider?: string) => {
  const a = await run(worldId, (tx, wl) => applyForJob(tx, wl, { openingId, citizenId }));
  return run(worldId, (tx, wl) => decideApplication(tx, wl, { applicationId: a.applicationId, decision: "hire", reason: "good fit", deciderCitizenId: decider }));
};

describe("hiring & contracts", () => {
  it("ineligible applicants (skill / qualification) cannot be hired; authority and self-decisions are checked", async () => {
    const { w, bakery, applicant } = await setup();
    const sk = await open(w.worldId, bakery.id, { requiredSkill: "astronomy", minSkillLevel: 10 });
    expect(await errCode(hire(w.worldId, sk.openingId, applicant.id))).toBe("INELIGIBLE_APPLICANT");
    const ql = await open(w.worldId, bakery.id, { requiredQualification: "baking_certificate" });
    expect(await errCode(hire(w.worldId, ql.openingId, applicant.id))).toBe("INELIGIBLE_APPLICANT");
    const o = await open(w.worldId, bakery.id);
    const a = await run(w.worldId, (tx, wl) => applyForJob(tx, wl, { openingId: o.openingId, citizenId: applicant.id }));
    expect(await errCode(run(w.worldId, (tx, wl) => decideApplication(tx, wl, { applicationId: a.applicationId, decision: "hire", reason: "x yz", deciderCitizenId: w.one("mayor").id })))).toBe("NOT_AUTHORIZED");
    expect(await errCode(run(w.worldId, (tx, wl) => applyForJob(tx, wl, { openingId: o.openingId, citizenId: applicant.id })))).toBe("ALREADY_APPLIED");
    const hired = await run(w.worldId, (tx, wl) => decideApplication(tx, wl, { applicationId: a.applicationId, decision: "hire", reason: "ok ok", deciderCitizenId: bakery.ownerCitizenId }));
    expect(hired.status).toBe("hired");
    expect(await errCode(run(w.worldId, (tx, wl) => decideApplication(tx, wl, { applicationId: a.applicationId, decision: "reject", reason: "late" })))).toBe("INVALID_TRANSITION");
  });
  it("qualifications come only from institution assessments: course → skill → credential → hire", async () => {
    const { w, bakery, applicant } = await setup();
    const [course] = await db.select().from(s.courses).where(and(eq(s.courses.worldId, w.worldId), eq(s.courses.code, "BAKE101")));
    const ql = await open(w.worldId, bakery.id, { requiredQualification: "baking_certificate" });
    const bal0 = await walletBal(w.worldId, "citizen", applicant.id);
    const en = await run(w.worldId, (tx, wl) => enroll(tx, wl, { courseId: course.id, citizenId: applicant.id }));
    expect(await walletBal(w.worldId, "citizen", applicant.id)).toBe(bal0 - 500);
    expect(await errCode(run(w.worldId, (tx, wl) => assess(tx, wl, { enrollmentId: en.enrollmentId })))).toBe("INSUFFICIENT_STUDY");
    await run(w.worldId, (tx, wl) => study(tx, wl, { enrollmentId: en.enrollmentId, citizenId: applicant.id, hours: 6 }));
    const r = await run(w.worldId, (tx, wl) => assess(tx, wl, { enrollmentId: en.enrollmentId }));
    expect(r.passed).toBe(true);
    const [q] = await db.select().from(s.qualifications).where(eq(s.qualifications.citizenId, applicant.id));
    expect(q.code).toBe("baking_certificate"); expect(q.basis).toBe("course_assessment");
    const [sk] = await db.select().from(s.citizenSkills).where(and(eq(s.citizenSkills.citizenId, applicant.id), eq(s.citizenSkills.skill, "baking")));
    expect(sk.provenance).toBe("course");
    expect((await hire(w.worldId, ql.openingId, applicant.id, bakery.ownerCitizenId)).status).toBe("hired");
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
  });
  it("validates contract transitions (resign/terminate/leave)", async () => {
    const { w, bakery, applicant } = await setup();
    const o = await open(w.worldId, bakery.id); const h = await hire(w.worldId, o.openingId, applicant.id);
    const cid = h.contractId!;
    expect(await errCode(run(w.worldId, (tx, wl) => setLeave(tx, wl, { contractId: cid, onLeave: false })))).toBe("INVALID_TRANSITION");
    await run(w.worldId, (tx, wl) => setLeave(tx, wl, { contractId: cid, onLeave: true }));
    await run(w.worldId, (tx, wl) => setLeave(tx, wl, { contractId: cid, onLeave: false }));
    expect(await errCode(run(w.worldId, (tx, wl) => endContract(tx, wl, { contractId: cid, kind: "resign", reason: "nope nope", actorCitizenId: w.one("mayor").id })))).toBe("NOT_AUTHORIZED");
    expect(await errCode(run(w.worldId, (tx, wl) => endContract(tx, wl, { contractId: cid, kind: "terminate", reason: "nope nope", actorCitizenId: applicant.id })))).toBe("NOT_AUTHORIZED");
    await run(w.worldId, (tx, wl) => endContract(tx, wl, { contractId: cid, kind: "terminate", reason: "restructuring", actorCitizenId: bakery.ownerCitizenId }));
    expect(await errCode(run(w.worldId, (tx, wl) => endContract(tx, wl, { contractId: cid, kind: "resign", reason: "again again" })))).toBe("INVALID_TRANSITION");
  });
});

describe("payroll", () => {
  it("pays from the employer wallet through a balanced ledger transaction and emits an event; creates no money", async () => {
    const { w, bakery, applicant } = await setup();
    const o = await open(w.worldId, bakery.id); const h = await hire(w.worldId, o.openingId, applicant.id);
    const [e0, c0] = [await walletBal(w.worldId, "business", bakery.id), await walletBal(w.worldId, "citizen", applicant.id)];
    const supply = (await reconcileLedger(w.worldId)).moneySupplyMinor;
    const r = await T(w.worldId, 7 * 1440);
    expect((r.payroll as { paid: number }).paid).toBeGreaterThanOrEqual(1);
    expect(await walletBal(w.worldId, "business", bakery.id)).toBe(e0 - 1500); expect(await walletBal(w.worldId, "citizen", applicant.id)).toBe(c0 + 1500);
    const ev = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'payroll.paid' and ${s.events.payload}->>'contractId' = ${h.contractId!}`);
    expect(ev).toHaveLength(1); expect((ev[0].payload as { fundedBy: { type: string } }).fundedBy.type).toBe("business");
    const rec = await reconcileLedger(w.worldId); expect(rec.ok).toBe(true); expect(rec.moneySupplyMinor).toBe(supply);
    await T(w.worldId, 60); // same period is never paid twice
    expect(await walletBal(w.worldId, "citizen", applicant.id)).toBe(c0 + 1500);
  });
  it("terminated employment is not paid; leave is paid; institutions fund their own payroll", async () => {
    const { w, bakery, applicant } = await setup();
    const o = await open(w.worldId, bakery.id); const h = await hire(w.worldId, o.openingId, applicant.id);
    await run(w.worldId, (tx, wl) => endContract(tx, wl, { contractId: h.contractId!, kind: "terminate", reason: "test end", actorCitizenId: bakery.ownerCitizenId }));
    const c0 = await walletBal(w.worldId, "citizen", applicant.id);
    await T(w.worldId, 7 * 1440); await T(w.worldId, 7 * 1440);
    expect(await walletBal(w.worldId, "citizen", applicant.id)).toBe(c0);
    const school = (await db.select().from(s.institutions).where(and(eq(s.institutions.worldId, w.worldId), eq(s.institutions.key, "learning_hall"))))[0];
    const io = await run(w.worldId, (tx, wl) => postOpening(tx, wl, { employerType: "institution", employerId: school.id, title: "Aide", salaryMinor: 700, payFrequencyDays: 7, actorCitizenId: (w.one("school_director")).id }));
    const h2 = await hire(w.worldId, io.openingId, w.one("resident").id, w.one("school_director").id);
    await run(w.worldId, (tx, wl) => setLeave(tx, wl, { contractId: h2.contractId!, onLeave: true }));
    const r0 = await walletBal(w.worldId, "citizen", w.one("resident").id);
    await T(w.worldId, 7 * 1440);
    expect(await walletBal(w.worldId, "citizen", w.one("resident").id)).toBe(r0 + 700);
  });
  it("unfunded payroll records arrears with no partial ledger effect, then pays once funded", async () => {
    const { w, bakery, applicant } = await setup();
    const o = await open(w.worldId, bakery.id); await hire(w.worldId, o.openingId, applicant.id);
    const cash = await walletBal(w.worldId, "business", bakery.id);
    await run(w.worldId, (tx, wl) => payExpense(tx, wl, { businessId: bakery.id, category: "rent", amountMinor: cash - 100 }));
    const c0 = await walletBal(w.worldId, "citizen", applicant.id);
    const r = await T(w.worldId, 7 * 1440);
    expect((r.payroll as { arrears: number }).arrears).toBe(1);
    expect(await walletBal(w.worldId, "citizen", applicant.id)).toBe(c0); expect(await walletBal(w.worldId, "business", bakery.id)).toBe(100);
    const arrears = await db.select().from(s.payrollRuns).where(and(eq(s.payrollRuns.worldId, w.worldId), eq(s.payrollRuns.status, "arrears")));
    expect(arrears).toHaveLength(1);
    await T(w.worldId, 60); // still no duplicate arrears record for the same period
    expect(await db.select().from(s.payrollRuns).where(and(eq(s.payrollRuns.worldId, w.worldId), eq(s.payrollRuns.status, "arrears")))).toHaveLength(1);
    const bread = await product(w.worldId, "BREAD");
    for (let i = 0; i < 5; i++) await run(w.worldId, (tx, wl) => purchase(tx, wl, { buyerType: "citizen", buyerId: w.one("mayor").id, productId: bread.id, quantity: 5 })).catch(() => undefined);
    await T(w.worldId, 60);
    expect(await walletBal(w.worldId, "citizen", applicant.id)).toBeGreaterThanOrEqual(c0 + 1500);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
    void api;
  });
});
