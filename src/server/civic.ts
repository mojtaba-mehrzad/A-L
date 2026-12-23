// Law & justice. Due-process workflow: complaint → respondent notice → investigation → evidence → defense → (hearing) →
// adjudication (law + evidence cited) → appeal window → penalty executed by the engine (never merely described in text).
import { and, count, eq, inArray, or, sql } from "drizzle-orm";
import * as s from "@/db/schema";
import { AppError, addDays, emit, requireCitizen, type Tx, type W } from "./core";
import { postLedger, treasuryWallet, walletOf } from "./economy";
import { remember } from "./memory";

export async function holdsRole(tx: Tx, worldId: string, citizenId: string, kind: string) {
  const r = await tx.select({ id: s.institutionRoles.id }).from(s.institutionRoles)
    .innerJoin(s.institutions, eq(s.institutions.id, s.institutionRoles.institutionId))
    .where(and(eq(s.institutionRoles.worldId, worldId), eq(s.institutionRoles.citizenId, citizenId), eq(s.institutionRoles.status, "active"), eq(s.institutions.kind, kind), eq(s.institutions.status, "active")));
  return r.length > 0;
}

/** Conflict-of-interest screen: party status, active relationships, shared household, employment ties with a party. */
export async function conflictReasons(tx: Tx, w: W, personId: string, parties: string[]) {
  const reasons: string[] = [];
  if (parties.includes(personId)) reasons.push("is a party to the case");
  if (!parties.length) return reasons;
  const rels = await tx.select().from(s.relationships).where(and(eq(s.relationships.worldId, w.id), eq(s.relationships.status, "active"),
    or(and(eq(s.relationships.aId, personId), inArray(s.relationships.bId, parties)), and(eq(s.relationships.bId, personId), inArray(s.relationships.aId, parties)))));
  for (const r of rels) if (!["neighbor", "colleague"].includes(r.type)) reasons.push(`active ${r.type} relationship with a party`);
  const mine = await tx.select().from(s.householdMembers).where(and(eq(s.householdMembers.citizenId, personId)));
  for (const m of mine.filter((x) => !x.leftAt)) {
    const share = await tx.select({ id: s.householdMembers.id }).from(s.householdMembers).where(and(eq(s.householdMembers.householdId, m.householdId), inArray(s.householdMembers.citizenId, parties)));
    if (share.length) reasons.push("shares a household with a party");
  }
  const biz = await tx.select({ id: s.businesses.id, owner: s.businesses.ownerCitizenId }).from(s.businesses).where(eq(s.businesses.worldId, w.id));
  const emp = await tx.select().from(s.employmentContracts).where(and(eq(s.employmentContracts.worldId, w.id), inArray(s.employmentContracts.status, ["active", "on_leave"]), eq(s.employmentContracts.employerType, "business")));
  for (const k of emp) {
    const owner = biz.find((b) => b.id === k.employerId)?.owner;
    if ((k.citizenId === personId && owner && parties.includes(owner)) || (owner === personId && parties.includes(k.citizenId))) reasons.push("employment tie with a party");
  }
  return [...new Set(reasons)];
}

// ───────── laws ─────────
export async function enactLaw(tx: Tx, w: W, i: { key: string; title: string; text: string; clauses?: string[]; maxFineMinor?: number; appealWindowDays?: number; defenseWindowDays?: number; jurisdictionInstitutionId?: string }) {
  let [law] = await tx.select().from(s.laws).where(and(eq(s.laws.worldId, w.id), eq(s.laws.key, i.key)));
  let version = 1;
  if (law) {
    const [{ n }] = await tx.select({ n: count() }).from(s.lawVersions).where(eq(s.lawVersions.lawId, law.id));
    version = n + 1;
    await tx.update(s.lawVersions).set({ status: "superseded" }).where(and(eq(s.lawVersions.lawId, law.id), eq(s.lawVersions.status, "active")));
  } else {
    [law] = await tx.insert(s.laws).values({ worldId: w.id, key: i.key, title: i.title, jurisdictionInstitutionId: i.jurisdictionInstitutionId }).returning();
  }
  const [v] = await tx.insert(s.lawVersions).values({ worldId: w.id, lawId: law.id, version, text: i.text, clauses: i.clauses ?? [], maxFineMinor: i.maxFineMinor ?? 0, appealWindowDays: i.appealWindowDays ?? 3, defenseWindowDays: i.defenseWindowDays ?? 2, effectiveAt: w.simulatedAt }).returning();
  const ev = await emit(tx, w, { type: version === 1 ? "law.enacted" : "law.amended", payload: { lawId: law.id, key: i.key, version, maxFineMinor: i.maxFineMinor ?? 0 } });
  return { lawId: law.id, lawVersionId: v.id, version, eventId: ev.id };
}

// ───────── cases ─────────
async function loadCase(tx: Tx, w: W, id: string) {
  const [c] = await tx.select().from(s.cases).where(and(eq(s.cases.id, id), eq(s.cases.worldId, w.id))).for("update");
  if (!c) throw new AppError("CASE_NOT_FOUND", "Case not found", 404);
  return c;
}
const custody = (tx: Tx, w: W, evidenceId: string, action: string, actorId: string, note?: string) =>
  tx.insert(s.evidenceCustody).values({ worldId: w.id, evidenceId, action, actorId, note, simulatedAt: w.simulatedAt });

export async function fileCase(tx: Tx, w: W, i: { complainantId: string; lawId: string; respondentId?: string; summary: string; citedEventIds?: string[] }) {
  await requireCitizen(tx, w.id, i.complainantId);
  const [law] = await tx.select().from(s.laws).where(and(eq(s.laws.id, i.lawId), eq(s.laws.worldId, w.id)));
  if (!law || law.status !== "active") throw new AppError("LAW_NOT_ACTIVE", "Law not found or not active", 404);
  const [lv] = await tx.select().from(s.lawVersions).where(and(eq(s.lawVersions.lawId, law.id), eq(s.lawVersions.status, "active")));
  if (!lv) throw new AppError("LAW_NOT_ACTIVE", "No active law version", 409);
  if (i.respondentId) {
    if (i.respondentId === i.complainantId) throw new AppError("INVALID_RESPONDENT", "Cannot file against oneself", 422);
    await requireCitizen(tx, w.id, i.respondentId);
  }
  const cited = [...new Set(i.citedEventIds ?? [])];
  if (cited.length !== (i.citedEventIds ?? []).length) throw new AppError("DUPLICATE_EVENTS", "Cited events must be distinct", 422);
  if (cited.length > 10) throw new AppError("TOO_MANY_EVENTS", "At most 10 cited events", 422);
  const evs = cited.length ? await tx.select().from(s.events).where(and(eq(s.events.worldId, w.id), inArray(s.events.id, cited))) : [];
  if (evs.length !== cited.length) throw new AppError("EVENT_NOT_FOUND", "Cited event not found in this world", 422);
  if (evs.some((e) => e.visibility !== "public")) throw new AppError("EVENT_NOT_PUBLIC", "Only public canonical events may be cited at filing", 422);
  const [{ n }] = await tx.select({ n: count() }).from(s.cases).where(eq(s.cases.worldId, w.id));
  const caseNo = `C-${String(n + 1).padStart(4, "0")}`;
  const notified = !!i.respondentId;
  const [c] = await tx.insert(s.cases).values({
    worldId: w.id, caseNo, lawVersionId: lv.id, complainantId: i.complainantId, respondentId: i.respondentId, summary: i.summary, filedAt: w.simulatedAt,
    notifiedAt: notified ? w.simulatedAt : null, defenseDueAt: notified ? addDays(w.simulatedAt, lv.defenseWindowDays) : null,
  }).returning();
  for (const e of evs) {
    const [ei] = await tx.insert(s.evidenceItems).values({ worldId: w.id, caseId: c.id, kind: "canonical_event", eventId: e.id, description: `Canonical event ${e.type} #${e.seq}`, provenance: `Canonical event ledger seq ${e.seq}, hash ${e.hash.slice(0, 12)}; cited by complainant`, submittedBy: i.complainantId, createdSimAt: w.simulatedAt }).returning();
    await custody(tx, w, ei.id, "submitted", i.complainantId, "cited at filing");
  }
  const ev = await emit(tx, w, { type: "case.filed", payload: { caseId: c.id, caseNo, lawId: law.id, lawVersionId: lv.id, complainantId: i.complainantId, respondentId: i.respondentId ?? null, citedEventIds: cited, note: "Summary is the complainant's claim, not established fact." } });
  await remember(tx, w, i.complainantId, { content: `Filed case ${caseNo} under '${law.title}'.`, eventIds: [ev.id], importance: 4 });
  if (notified) {
    const nev = await emit(tx, w, { type: "case.respondent_notified", visibility: "restricted", causation: ev.id, payload: { caseId: c.id, respondentId: i.respondentId, defenseDueAt: c.defenseDueAt!.toISOString() } });
    await remember(tx, w, i.respondentId!, { content: `Notified of case ${caseNo}; defense due ${c.defenseDueAt!.toISOString()}.`, eventIds: [nev.id], importance: 5 });
  }
  return { caseId: c.id, caseNo, eventId: ev.id };
}

export async function openInvestigation(tx: Tx, w: W, i: { caseId: string; investigatorId: string }) {
  const c = await loadCase(tx, w, i.caseId);
  if (c.status !== "filed") throw new AppError("INVALID_TRANSITION", `Case is ${c.status}; investigation requires 'filed'`, 409);
  await requireCitizen(tx, w.id, i.investigatorId);
  if (!(await holdsRole(tx, w.id, i.investigatorId, "police"))) throw new AppError("NOT_AUTHORIZED", "Investigator must hold an active role in a law-enforcement institution", 403);
  const parties = [c.complainantId, c.respondentId].filter(Boolean) as string[];
  const r = await conflictReasons(tx, w, i.investigatorId, parties);
  if (r.length) throw new AppError("CONFLICT_OF_INTEREST", `Investigator conflict: ${r.join("; ")}`, 422, { reasons: r });
  await tx.update(s.cases).set({ status: "investigating", investigatorId: i.investigatorId }).where(eq(s.cases.id, c.id));
  const ev = await emit(tx, w, { type: "case.investigation_opened", payload: { caseId: c.id, investigatorId: i.investigatorId } });
  return { caseId: c.id, status: "investigating", eventId: ev.id };
}

export async function addEvidence(tx: Tx, w: W, i: { caseId: string; submittedBy: string; kind: string; eventId?: string; content?: string; description?: string }) {
  const c = await loadCase(tx, w, i.caseId);
  if (!["investigating", "defense_open", "hearing"].includes(c.status)) throw new AppError("INVALID_TRANSITION", `Evidence cannot be added while case is ${c.status}`, 409);
  await requireCitizen(tx, w.id, i.submittedBy);
  const allowed = [c.investigatorId, c.respondentId, c.complainantId];
  if (!allowed.includes(i.submittedBy)) throw new AppError("NOT_AUTHORIZED", "Only case participants may submit evidence", 403);
  if (i.kind === "model_reasoning" || i.kind === "private_reasoning") throw new AppError("EVIDENCE_NOT_ADMISSIBLE", "Model reasoning is not evidence", 422);
  if (i.kind === "canonical_event") {
    if (!i.eventId) throw new AppError("INVALID_EVIDENCE", "eventId required", 422);
    const [e] = await tx.select().from(s.events).where(and(eq(s.events.id, i.eventId), eq(s.events.worldId, w.id)));
    if (!e) throw new AppError("EVENT_NOT_FOUND", "Event not found in this world", 422);
    if (e.visibility === "private") throw new AppError("EVIDENCE_NOT_ADMISSIBLE", "Private events cannot be entered as evidence", 422);
    const [dup] = await tx.select({ id: s.evidenceItems.id }).from(s.evidenceItems).where(and(eq(s.evidenceItems.caseId, c.id), eq(s.evidenceItems.eventId, e.id)));
    if (dup) throw new AppError("DUPLICATE_EVIDENCE", "Event already entered", 409);
    const [ei] = await tx.insert(s.evidenceItems).values({ worldId: w.id, caseId: c.id, kind: "canonical_event", eventId: e.id, description: i.description ?? `Canonical event ${e.type} #${e.seq}`, provenance: `Canonical event ledger seq ${e.seq}, hash ${e.hash.slice(0, 12)}`, submittedBy: i.submittedBy, createdSimAt: w.simulatedAt }).returning();
    await custody(tx, w, ei.id, "submitted", i.submittedBy);
    const ev = await emit(tx, w, { type: "case.evidence_added", visibility: "restricted", payload: { caseId: c.id, evidenceId: ei.id, kind: "canonical_event", eventId: e.id } });
    return { evidenceId: ei.id, eventId: ev.id };
  }
  if (i.kind === "witness_statement") {
    if (!i.content || i.content.length < 5) throw new AppError("INVALID_EVIDENCE", "Statement content required", 422);
    const [st] = await tx.insert(s.caseStatements).values({ worldId: w.id, caseId: c.id, citizenId: i.submittedBy, kind: "witness", content: i.content, createdSimAt: w.simulatedAt }).returning();
    const [ei] = await tx.insert(s.evidenceItems).values({ worldId: w.id, caseId: c.id, kind: "witness_statement", statementId: st.id, description: "Witness statement (testimony — a claim, not a canonical fact)", provenance: `Statement by citizen ${i.submittedBy} at ${w.simulatedAt.toISOString()}`, submittedBy: i.submittedBy, createdSimAt: w.simulatedAt }).returning();
    await custody(tx, w, ei.id, "submitted", i.submittedBy);
    const ev = await emit(tx, w, { type: "case.evidence_added", visibility: "restricted", payload: { caseId: c.id, evidenceId: ei.id, kind: "witness_statement" } });
    return { evidenceId: ei.id, eventId: ev.id };
  }
  throw new AppError("INVALID_EVIDENCE", `Unsupported evidence kind '${i.kind}' (v0.2 supports canonical_event, witness_statement)`, 422);
}

export async function submitDefense(tx: Tx, w: W, i: { caseId: string; citizenId: string; content: string }) {
  const c = await loadCase(tx, w, i.caseId);
  if (c.respondentId !== i.citizenId) throw new AppError("NOT_AUTHORIZED", "Only the respondent may submit a defense", 403);
  await requireCitizen(tx, w.id, i.citizenId);
  if (!["filed", "investigating", "defense_open", "hearing"].includes(c.status)) throw new AppError("INVALID_TRANSITION", `Defense cannot be submitted while case is ${c.status}`, 409);
  if (i.content.trim().length < 5) throw new AppError("INVALID_DEFENSE", "Defense text too short", 422);
  const [st] = await tx.insert(s.caseStatements).values({ worldId: w.id, caseId: c.id, citizenId: i.citizenId, kind: "defense", content: i.content, createdSimAt: w.simulatedAt }).returning();
  const ev = await emit(tx, w, { type: "case.defense_submitted", visibility: "restricted", payload: { caseId: c.id, statementId: st.id, respondentId: i.citizenId } });
  await remember(tx, w, i.citizenId, { content: `Submitted defense in case ${c.caseNo}.`, eventIds: [ev.id], importance: 4 });
  return { statementId: st.id, eventId: ev.id };
}

async function checkAdjudicator(tx: Tx, w: W, c: typeof s.cases.$inferSelect, adjudicatorId: string) {
  await requireCitizen(tx, w.id, adjudicatorId);
  if (!(await holdsRole(tx, w.id, adjudicatorId, "judiciary"))) throw new AppError("NOT_AUTHORIZED", "Adjudicator must hold an active judiciary role", 403);
  const parties = [c.complainantId, c.respondentId].filter(Boolean) as string[];
  const r = await conflictReasons(tx, w, adjudicatorId, parties);
  if (c.investigatorId === adjudicatorId) r.push("investigated the same case");
  if (r.length) throw new AppError("CONFLICT_OF_INTEREST", `Adjudicator conflict: ${r.join("; ")}`, 422, { reasons: r });
}

export async function holdHearing(tx: Tx, w: W, i: { caseId: string; adjudicatorId: string; record: string }) {
  const c = await loadCase(tx, w, i.caseId);
  if (!["investigating", "defense_open"].includes(c.status)) throw new AppError("INVALID_TRANSITION", `Hearing requires an investigated case (is ${c.status})`, 409);
  await checkAdjudicator(tx, w, c, i.adjudicatorId);
  await tx.insert(s.hearings).values({ worldId: w.id, caseId: c.id, adjudicatorId: i.adjudicatorId, heldAt: w.simulatedAt, record: i.record });
  await tx.update(s.cases).set({ status: "hearing", adjudicatorId: i.adjudicatorId }).where(eq(s.cases.id, c.id));
  const ev = await emit(tx, w, { type: "case.hearing_held", visibility: "restricted", payload: { caseId: c.id, adjudicatorId: i.adjudicatorId } });
  return { caseId: c.id, status: "hearing", eventId: ev.id };
}

export async function adjudicate(tx: Tx, w: W, i: { caseId: string; adjudicatorId: string; outcome: "upheld" | "dismissed" | "inconclusive"; rationale: string; evidenceIds?: string[]; fineMinor?: number }) {
  const c = await loadCase(tx, w, i.caseId);
  if (!["investigating", "defense_open", "hearing"].includes(c.status)) throw new AppError("INVALID_TRANSITION", `Case is ${c.status}; cannot adjudicate`, 409);
  await checkAdjudicator(tx, w, c, i.adjudicatorId);
  const [lv] = await tx.select().from(s.lawVersions).where(eq(s.lawVersions.id, c.lawVersionId));
  if (c.respondentId) {
    const [def] = await tx.select({ id: s.caseStatements.id }).from(s.caseStatements).where(and(eq(s.caseStatements.caseId, c.id), eq(s.caseStatements.kind, "defense")));
    if (!def && (!c.defenseDueAt || c.defenseDueAt > w.simulatedAt))
      throw new AppError("DEFENSE_PERIOD_OPEN", "Respondent must submit a defense or the defense period must expire before adjudication", 409, { defenseDueAt: c.defenseDueAt });
  }
  if (i.rationale.trim().length < 10) throw new AppError("INVALID_RATIONALE", "Rationale required", 422);
  const evIds = [...new Set(i.evidenceIds ?? [])];
  const items = evIds.length ? await tx.select().from(s.evidenceItems).where(and(eq(s.evidenceItems.caseId, c.id), inArray(s.evidenceItems.id, evIds))) : [];
  if (items.length !== evIds.length) throw new AppError("EVIDENCE_NOT_IN_CASE", "Cited evidence does not belong to this case", 422);
  const fine = i.fineMinor ?? 0;
  if (i.outcome === "upheld") {
    if (!items.length) throw new AppError("EVIDENCE_REQUIRED", "An upheld complaint requires at least one evidence record", 422);
    if (fine > lv.maxFineMinor) throw new AppError("PENALTY_NOT_AUTHORIZED", `Fine ${fine} exceeds the maximum ${lv.maxFineMinor} defined by the applicable law`, 422);
    if (fine > 0 && !c.respondentId) throw new AppError("PENALTY_NOT_AUTHORIZED", "A fine requires a respondent", 422);
  } else if (fine !== 0) throw new AppError("PENALTY_NOT_AUTHORIZED", "Only upheld complaints may carry a penalty", 422);
  if (!Number.isInteger(fine) || fine < 0) throw new AppError("INVALID_AMOUNT", "Fine must be a non-negative integer");
  const windowEnd = addDays(w.simulatedAt, lv.appealWindowDays);
  const [a] = await tx.insert(s.adjudications).values({ worldId: w.id, caseId: c.id, adjudicatorId: i.adjudicatorId, outcome: i.outcome, rationale: i.rationale, lawVersionId: lv.id, evidenceIds: evIds, fineMinor: fine, penaltyStatus: fine > 0 ? "pending" : "none", appealWindowEndsAt: windowEnd, decidedAt: w.simulatedAt }).returning();
  for (const it of items) await custody(tx, w, it.id, "relied_upon", i.adjudicatorId, `adjudication ${a.id}`);
  await tx.update(s.cases).set({ status: "adjudicated", adjudicatorId: i.adjudicatorId }).where(eq(s.cases.id, c.id));
  await tx.insert(s.scheduledEvents).values({ worldId: w.id, dueAt: windowEnd, kind: "case.finalize", payload: { adjudicationId: a.id }, dedupeKey: `finalize:${a.id}` });
  const ev = await emit(tx, w, { type: "case.adjudicated", payload: { caseId: c.id, adjudicationId: a.id, outcome: i.outcome, lawVersionId: lv.id, evidenceIds: evIds, fineMinor: fine, appealWindowEndsAt: windowEnd.toISOString() } });
  for (const p of [c.complainantId, c.respondentId].filter(Boolean) as string[]) await remember(tx, w, p, { content: `Case ${c.caseNo} adjudicated: ${i.outcome}.`, eventIds: [ev.id], importance: 5 });
  return { adjudicationId: a.id, outcome: i.outcome, appealWindowEndsAt: windowEnd.toISOString(), eventId: ev.id };
}

export async function executePenalty(tx: Tx, w: W, adjudicationId: string) {
  const [a] = await tx.select().from(s.adjudications).where(eq(s.adjudications.id, adjudicationId)).for("update");
  if (!a || a.penaltyStatus !== "pending") return { skipped: true };
  const c = await loadCase(tx, w, a.caseId);
  const rw = await walletOf(tx, w.id, "citizen", c.respondentId!);
  const tr = await treasuryWallet(tx, w.id);
  try {
    const txId = await postLedger(tx, w, { kind: "penalty_fine", memo: `Fine for case ${c.caseNo}`, entries: [{ walletId: rw.id, amount: -a.fineMinor }, { walletId: tr.id, amount: a.fineMinor }] });
    await tx.update(s.adjudications).set({ penaltyStatus: "executed" }).where(eq(s.adjudications.id, a.id));
    await tx.update(s.citizens).set({ reputation: sql`${s.citizens.reputation} - 5` }).where(eq(s.citizens.id, c.respondentId!));
    const ev = await emit(tx, w, { type: "penalty.executed", payload: { adjudicationId: a.id, caseId: c.id, respondentId: c.respondentId, fineMinor: a.fineMinor, transactionId: txId, legalBasis: a.lawVersionId } });
    await remember(tx, w, c.respondentId!, { content: `Fine of ${a.fineMinor} paid for case ${c.caseNo}.`, eventIds: [ev.id], importance: 4 });
    return { executed: true, transactionId: txId };
  } catch (e) {
    if (!(e instanceof AppError) || e.code !== "INSUFFICIENT_FUNDS") throw e;
    await tx.update(s.adjudications).set({ penaltyStatus: "unpaid" }).where(eq(s.adjudications.id, a.id));
    await emit(tx, w, { type: "penalty.unpaid", payload: { adjudicationId: a.id, caseId: c.id, respondentId: c.respondentId, fineMinor: a.fineMinor } });
    return { executed: false, unpaid: true };
  }
}

/** Scheduled at the end of the appeal window: executes a pending penalty (unless suspended by appeal) and closes the case. */
export async function finalizeCase(tx: Tx, w: W, adjudicationId: string) {
  const [a] = await tx.select().from(s.adjudications).where(eq(s.adjudications.id, adjudicationId));
  if (!a) return { skipped: true };
  const [c] = await tx.select().from(s.cases).where(eq(s.cases.id, a.caseId));
  if (c.status !== "adjudicated") return { skipped: true, reason: `case is ${c.status}` };
  if (a.penaltyStatus === "pending") await executePenalty(tx, w, a.id);
  await tx.update(s.cases).set({ status: "closed", closedAt: w.simulatedAt }).where(eq(s.cases.id, c.id));
  await emit(tx, w, { type: "case.closed", payload: { caseId: c.id, caseNo: c.caseNo, outcome: a.outcome } });
  return { closed: true };
}

export async function fileAppeal(tx: Tx, w: W, i: { adjudicationId: string; appellantId: string; grounds: string }) {
  const [a] = await tx.select().from(s.adjudications).where(and(eq(s.adjudications.id, i.adjudicationId), eq(s.adjudications.worldId, w.id))).for("update");
  if (!a) throw new AppError("ADJUDICATION_NOT_FOUND", "Adjudication not found", 404);
  if (a.isAppealReview) throw new AppError("APPEAL_NOT_ALLOWED", "Appeal reviews are final in v0.2", 409);
  const c = await loadCase(tx, w, a.caseId);
  if (c.status !== "adjudicated") throw new AppError("INVALID_TRANSITION", `Case is ${c.status}; appeal requires 'adjudicated'`, 409);
  if (!a.appealWindowEndsAt || a.appealWindowEndsAt < w.simulatedAt) throw new AppError("APPEAL_WINDOW_CLOSED", "Appeal window has closed", 409);
  const aggrieved = a.outcome === "upheld" ? c.respondentId : c.complainantId;
  if (i.appellantId !== aggrieved) throw new AppError("NOT_AUTHORIZED", "Only the aggrieved party may appeal this outcome", 403);
  await requireCitizen(tx, w.id, i.appellantId);
  if (i.grounds.trim().length < 10) throw new AppError("INVALID_GROUNDS", "Grounds required (min 10 chars)", 422);
  const [ap] = await tx.insert(s.appeals).values({ worldId: w.id, adjudicationId: a.id, appellantId: i.appellantId, grounds: i.grounds, filedAt: w.simulatedAt }).returning();
  if (a.penaltyStatus === "pending") await tx.update(s.adjudications).set({ penaltyStatus: "suspended" }).where(eq(s.adjudications.id, a.id));
  await tx.update(s.cases).set({ status: "appealed" }).where(eq(s.cases.id, c.id));
  const ev = await emit(tx, w, { type: "case.appeal_filed", payload: { caseId: c.id, appealId: ap.id, adjudicationId: a.id, appellantId: i.appellantId } });
  return { appealId: ap.id, eventId: ev.id };
}

export async function decideAppeal(tx: Tx, w: W, i: { appealId: string; reviewerId: string; decision: "upheld_original" | "overturned"; reason: string }) {
  const [ap] = await tx.select().from(s.appeals).where(and(eq(s.appeals.id, i.appealId), eq(s.appeals.worldId, w.id))).for("update");
  if (!ap) throw new AppError("APPEAL_NOT_FOUND", "Appeal not found", 404);
  if (ap.status !== "filed") throw new AppError("INVALID_TRANSITION", `Appeal already ${ap.status}`, 409);
  const [a] = await tx.select().from(s.adjudications).where(eq(s.adjudications.id, ap.adjudicationId)).for("update");
  const c = await loadCase(tx, w, a.caseId);
  await checkAdjudicator(tx, w, c, i.reviewerId);
  if (a.adjudicatorId === i.reviewerId) throw new AppError("CONFLICT_OF_INTEREST", "Appeal must be reviewed by a different adjudicator", 422);
  if (i.reason.trim().length < 10) throw new AppError("INVALID_RATIONALE", "Reason required", 422);
  await tx.update(s.appeals).set({ status: i.decision, reviewerId: i.reviewerId, decisionReason: i.reason, decidedAt: w.simulatedAt }).where(eq(s.appeals.id, ap.id));
  let penalty: unknown = null;
  if (i.decision === "overturned") {
    await tx.update(s.adjudications).set({ penaltyStatus: a.fineMinor > 0 ? "voided" : "none" }).where(eq(s.adjudications.id, a.id));
    await tx.insert(s.adjudications).values({ worldId: w.id, caseId: c.id, adjudicatorId: i.reviewerId, outcome: "dismissed", rationale: `Appeal review overturned: ${i.reason}`, lawVersionId: a.lawVersionId, evidenceIds: a.evidenceIds, isAppealReview: true, decidedAt: w.simulatedAt });
  } else if (a.penaltyStatus === "suspended") {
    await tx.update(s.adjudications).set({ penaltyStatus: "pending" }).where(eq(s.adjudications.id, a.id));
    await tx.update(s.cases).set({ status: "adjudicated" }).where(eq(s.cases.id, c.id));
    penalty = await executePenalty(tx, w, a.id);
  }
  await tx.update(s.cases).set({ status: "closed", closedAt: w.simulatedAt }).where(eq(s.cases.id, c.id));
  const ev = await emit(tx, w, { type: "case.appeal_decided", payload: { caseId: c.id, appealId: ap.id, decision: i.decision, reviewerId: i.reviewerId, penalty } });
  return { appealId: ap.id, decision: i.decision, eventId: ev.id };
}
