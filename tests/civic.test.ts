import { describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db, errCode, freshWorld, run, s, walletBal } from "./helpers";
import * as civ from "@/server/civic";
import * as soc from "@/server/society";
import { reconcileLedger, verifyEvents } from "@/server/integrity";
import { tick } from "@/server/tick";
import { runCtx } from "@/server/core";

const T = (worldId: string, minutes: number) => runCtx({ actorType: "architect" }, () => tick(worldId, { minutes }));
async function setup() {
  const w = await freshWorld(12);
  const [law] = await db.select().from(s.laws).where(and(eq(s.laws.worldId, w.worldId), eq(s.laws.key, "fair_dealing")));
  const [pubEvent] = await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.type, "business.founded")));
  const complainant = w.one("resident"), respondent = w.one("workshop_owner");
  const [police] = w.byRole("police_officer"), [judge1, judge2] = w.byRole("judge");
  const file = (extra: object = {}) => run(w.worldId, (tx, wl) => civ.fileCase(tx, wl, { complainantId: complainant.id, lawId: law.id, respondentId: respondent.id, summary: "Respondent allegedly misrepresented funds.", citedEventIds: [pubEvent.id], ...extra }));
  return { w, law, pubEvent, complainant, respondent, police, judge1, judge2, file };
}
const evidenceOf = async (caseId: string) => (await db.select().from(s.evidenceItems).where(eq(s.evidenceItems.caseId, caseId)));

describe("complaint → investigation → evidence", () => {
  it("files a case citing public events, notifies the respondent and records custody", async () => {
    const { w, file, respondent } = await setup();
    const c = await file();
    const [row] = await db.select().from(s.cases).where(eq(s.cases.id, c.caseId));
    expect(row.status).toBe("filed"); expect(row.notifiedAt).toBeTruthy(); expect(row.defenseDueAt).toBeTruthy();
    const ev = await evidenceOf(c.caseId); expect(ev).toHaveLength(1); expect(ev[0].provenance).toMatch(/Canonical event ledger/);
    const cust = await db.select().from(s.evidenceCustody).where(eq(s.evidenceCustody.evidenceId, ev[0].id)); expect(cust[0].action).toBe("submitted");
    const notified = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'case.respondent_notified'`);
    expect(notified).toHaveLength(1); expect(notified[0].visibility).toBe("restricted");
    const mem = await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.citizenId, respondent.id));
    expect(mem.some((m) => m.content.includes("Notified of case"))).toBe(true);
  });
  it("rejects inactive complainants, self-filing, duplicate/too many/non-public/foreign events", async () => {
    const { w, file, complainant, pubEvent, law } = await setup();
    expect(await errCode(file({ respondentId: complainant.id }))).toBe("INVALID_RESPONDENT");
    expect(await errCode(file({ citedEventIds: [pubEvent.id, pubEvent.id] }))).toBe("DUPLICATE_EVENTS");
    expect(await errCode(file({ citedEventIds: ["11111111-1111-4111-8111-111111111111"] }))).toBe("EVENT_NOT_FOUND");
    const other = await freshWorld(3); const [foreign] = await db.select().from(s.events).where(eq(s.events.worldId, other.worldId)).limit(1);
    expect(await errCode(file({ citedEventIds: [foreign.id] }))).toBe("EVENT_NOT_FOUND");
    const [restricted] = await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.visibility, "restricted"))).limit(1);
    if (restricted) expect(await errCode(file({ citedEventIds: [restricted.id] }))).toBe("EVENT_NOT_PUBLIC");
    await db.update(s.citizens).set({ status: "suspended" }).where(eq(s.citizens.id, complainant.id));
    expect(await errCode(file())).toBe("CITIZEN_INACTIVE");
    void law;
  });
  it("enforces investigator authority and conflicts; evidence rules reject model reasoning and foreign events", async () => {
    const { w, file, police, complainant, respondent } = await setup();
    const c = await file();
    expect(await errCode(run(w.worldId, (tx, wl) => civ.openInvestigation(tx, wl, { caseId: c.caseId, investigatorId: w.one("resident").id })))).toBe("NOT_AUTHORIZED");
    // conflict via active relationship with a party
    const rel = await run(w.worldId, (tx, wl) => soc.proposeRelationship(tx, wl, { aId: police.id, bId: respondent.id, type: "friend", provenance: "test" }));
    await run(w.worldId, (tx, wl) => soc.respondRelationship(tx, wl, { relationshipId: rel.relationshipId, citizenId: respondent.id, accept: true }));
    expect(await errCode(run(w.worldId, (tx, wl) => civ.openInvestigation(tx, wl, { caseId: c.caseId, investigatorId: police.id })))).toBe("CONFLICT_OF_INTEREST");
    await run(w.worldId, (tx, wl) => soc.endRelationship(tx, wl, { relationshipId: rel.relationshipId, citizenId: police.id }));
    await run(w.worldId, (tx, wl) => civ.openInvestigation(tx, wl, { caseId: c.caseId, investigatorId: police.id }));
    expect(await errCode(run(w.worldId, (tx, wl) => civ.openInvestigation(tx, wl, { caseId: c.caseId, investigatorId: police.id })))).toBe("INVALID_TRANSITION");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: police.id, kind: "model_reasoning", content: "the model thinks so" })))).toBe("EVIDENCE_NOT_ADMISSIBLE");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: police.id, kind: "canonical_event", eventId: "11111111-1111-4111-8111-111111111111" })))).toBe("EVENT_NOT_FOUND");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: w.one("mayor").id, kind: "witness_statement", content: "I saw it happen" })))).toBe("NOT_AUTHORIZED");
    const st = await run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: police.id, kind: "witness_statement", content: "Witness account recorded by officer." }));
    const [item] = await db.select().from(s.evidenceItems).where(eq(s.evidenceItems.id, st.evidenceId));
    expect(item.description).toMatch(/not a canonical fact/);
    expect(await errCode(run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: complainant.id, kind: "document", content: "x" })))).toBe("INVALID_EVIDENCE");
  });
});

describe("defense, adjudication, appeals and penalties", () => {
  const upToAdjudicationReady = async () => {
    const x = await setup(); const c = await x.file();
    await run(x.w.worldId, (tx, wl) => civ.openInvestigation(tx, wl, { caseId: c.caseId, investigatorId: x.police.id }));
    const ev = (await evidenceOf(c.caseId))[0];
    return { ...x, c, ev };
  };
  it("requires defense opportunity, law-bounded penalties, evidence for upheld outcomes, and conflict-free judges", async () => {
    const { w, c, ev, judge1, judge2, respondent, complainant } = await upToAdjudicationReady();
    const adj = (o: object) => run(w.worldId, (tx, wl) => civ.adjudicate(tx, wl, { caseId: c.caseId, adjudicatorId: judge1.id, outcome: "upheld", rationale: "Evidence shows the misrepresentation.", evidenceIds: [ev.id], fineMinor: 1500, ...o }));
    expect(await errCode(adj({}))).toBe("DEFENSE_PERIOD_OPEN");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.submitDefense(tx, wl, { caseId: c.caseId, citizenId: complainant.id, content: "not my case" })))).toBe("NOT_AUTHORIZED");
    await run(w.worldId, (tx, wl) => civ.submitDefense(tx, wl, { caseId: c.caseId, citizenId: respondent.id, content: "I deny the allegation; funds were valid." }));
    expect((await db.select().from(s.caseStatements).where(eq(s.caseStatements.kind, "defense"))).some((x) => x.caseId === c.caseId)).toBe(true);
    expect(await errCode(adj({ evidenceIds: [], fineMinor: 0 }))).toBe("EVIDENCE_REQUIRED");
    expect(await errCode(adj({ fineMinor: 99999 }))).toBe("PENALTY_NOT_AUTHORIZED");
    expect(await errCode(adj({ outcome: "dismissed", fineMinor: 10 }))).toBe("PENALTY_NOT_AUTHORIZED");
    expect(await errCode(adj({ evidenceIds: ["11111111-1111-4111-8111-111111111111"] }))).toBe("EVIDENCE_NOT_IN_CASE");
    expect(await errCode(adj({ adjudicatorId: w.one("resident").id }))).toBe("NOT_AUTHORIZED");
    expect(await errCode(adj({ adjudicatorId: respondent.id }))).toBe("NOT_AUTHORIZED");
    const rel = await run(w.worldId, (tx, wl) => soc.proposeRelationship(tx, wl, { aId: judge2.id, bId: complainant.id, type: "partner", provenance: "test" }));
    await run(w.worldId, (tx, wl) => soc.respondRelationship(tx, wl, { relationshipId: rel.relationshipId, citizenId: complainant.id, accept: true }));
    expect(await errCode(adj({ adjudicatorId: judge2.id }))).toBe("CONFLICT_OF_INTEREST");
    const r = await adj({});
    expect(r.outcome).toBe("upheld");
    const [a] = await db.select().from(s.adjudications).where(eq(s.adjudications.id, r.adjudicationId));
    expect(a.evidenceIds).toEqual([ev.id]); expect(a.lawVersionId).toBeTruthy(); expect(a.penaltyStatus).toBe("pending");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.addEvidence(tx, wl, { caseId: c.caseId, submittedBy: complainant.id, kind: "witness_statement", content: "too late for this" })))).toBe("INVALID_TRANSITION");
  });
  it("executes the fine via the ledger after the appeal window; closes the case; no execution before", async () => {
    const { w, c, ev, judge1, respondent } = await upToAdjudicationReady();
    await T(w.worldId, 3 * 1440); // defense window (2d) elapses without a defense
    await run(w.worldId, (tx, wl) => civ.adjudicate(tx, wl, { caseId: c.caseId, adjudicatorId: judge1.id, outcome: "upheld", rationale: "Evidence supports the complaint.", evidenceIds: [ev.id], fineMinor: 1000 }));
    const bal = await walletBal(w.worldId, "citizen", respondent.id); const tr0 = await walletBal(w.worldId, "system", "treasury");
    await T(w.worldId, 1440); expect(await walletBal(w.worldId, "citizen", respondent.id)).toBe(bal);
    await T(w.worldId, 3 * 1440);
    expect(await walletBal(w.worldId, "citizen", respondent.id)).toBe(bal - 1000); expect(await walletBal(w.worldId, "system", "treasury")).toBe(tr0 + 1000);
    const [row] = await db.select().from(s.cases).where(eq(s.cases.id, c.caseId)); expect(row.status).toBe("closed");
    const pe = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'penalty.executed'`); expect(pe).toHaveLength(1);
    await T(w.worldId, 3 * 1440); expect(await walletBal(w.worldId, "citizen", respondent.id)).toBe(bal - 1000);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true); expect((await verifyEvents(w.worldId)).ok).toBe(true);
  });
  it("appeal rules: aggrieved party only, within window, independent reviewer; overturn voids the penalty", async () => {
    const { w, c, ev, judge1, judge2, respondent, complainant } = await upToAdjudicationReady();
    await run(w.worldId, (tx, wl) => civ.submitDefense(tx, wl, { caseId: c.caseId, citizenId: respondent.id, content: "I deny the allegation entirely." }));
    const r = await run(w.worldId, (tx, wl) => civ.adjudicate(tx, wl, { caseId: c.caseId, adjudicatorId: judge1.id, outcome: "upheld", rationale: "Evidence supports the complaint.", evidenceIds: [ev.id], fineMinor: 1200 }));
    expect(await errCode(run(w.worldId, (tx, wl) => civ.fileAppeal(tx, wl, { adjudicationId: r.adjudicationId, appellantId: complainant.id, grounds: "I am not the aggrieved party here" })))).toBe("NOT_AUTHORIZED");
    const ap = await run(w.worldId, (tx, wl) => civ.fileAppeal(tx, wl, { adjudicationId: r.adjudicationId, appellantId: respondent.id, grounds: "The evidence does not show misrepresentation." }));
    expect(await errCode(run(w.worldId, (tx, wl) => civ.fileAppeal(tx, wl, { adjudicationId: r.adjudicationId, appellantId: respondent.id, grounds: "second appeal attempt here" })))).toBe("INVALID_TRANSITION");
    const [a1] = await db.select().from(s.adjudications).where(eq(s.adjudications.id, r.adjudicationId)); expect(a1.penaltyStatus).toBe("suspended");
    expect(await errCode(run(w.worldId, (tx, wl) => civ.decideAppeal(tx, wl, { appealId: ap.appealId, reviewerId: judge1.id, decision: "overturned", reason: "reviewing own decision" })))).toBe("CONFLICT_OF_INTEREST");
    const bal = await walletBal(w.worldId, "citizen", respondent.id);
    await run(w.worldId, (tx, wl) => civ.decideAppeal(tx, wl, { appealId: ap.appealId, reviewerId: judge2.id, decision: "overturned", reason: "Evidence insufficient on review." }));
    const [a2] = await db.select().from(s.adjudications).where(eq(s.adjudications.id, r.adjudicationId)); expect(a2.penaltyStatus).toBe("voided");
    await T(w.worldId, 5 * 1440); expect(await walletBal(w.worldId, "citizen", respondent.id)).toBe(bal);
    const [row] = await db.select().from(s.cases).where(eq(s.cases.id, c.caseId)); expect(row.status).toBe("closed");
  });
  it("upholding the original on appeal executes the penalty; appeals after the window are refused", async () => {
    const { w, c, ev, judge1, judge2, respondent } = await upToAdjudicationReady();
    await run(w.worldId, (tx, wl) => civ.submitDefense(tx, wl, { caseId: c.caseId, citizenId: respondent.id, content: "I deny the allegation entirely." }));
    const r = await run(w.worldId, (tx, wl) => civ.adjudicate(tx, wl, { caseId: c.caseId, adjudicatorId: judge1.id, outcome: "upheld", rationale: "Evidence supports the complaint.", evidenceIds: [ev.id], fineMinor: 800 }));
    const ap = await run(w.worldId, (tx, wl) => civ.fileAppeal(tx, wl, { adjudicationId: r.adjudicationId, appellantId: respondent.id, grounds: "I contest the evidence relied upon." }));
    const bal = await walletBal(w.worldId, "citizen", respondent.id);
    await run(w.worldId, (tx, wl) => civ.decideAppeal(tx, wl, { appealId: ap.appealId, reviewerId: judge2.id, decision: "upheld_original", reason: "Original findings stand on review." }));
    expect(await walletBal(w.worldId, "citizen", respondent.id)).toBe(bal - 800);
    expect(await errCode(run(w.worldId, (tx, wl) => civ.fileAppeal(tx, wl, { adjudicationId: r.adjudicationId, appellantId: respondent.id, grounds: "appeal after case closed" })))).toBe("INVALID_TRANSITION");
  });
  it("versioned laws: amendment supersedes the active version without rewriting history", async () => {
    const { w, law } = await setup();
    const r = await run(w.worldId, (tx, wl) => civ.enactLaw(tx, wl, { key: "fair_dealing", title: law.title, text: "Amended text for fair dealing.", maxFineMinor: 3000 }));
    expect(r.version).toBe(2);
    const vs = await db.select().from(s.lawVersions).where(eq(s.lawVersions.lawId, law.id));
    expect(vs.filter((v) => v.status === "active")).toHaveLength(1); expect(vs.find((v) => v.version === 1)!.status).toBe("superseded");
  });
});

describe("elections", () => {
  it("runs registration → campaign → secret voting → certification with audit trail; installs the winner", async () => {
    const w = await freshWorld(12); const [inst] = await db.select().from(s.institutions).where(and(eq(s.institutions.worldId, w.worldId), eq(s.institutions.key, "city_hall")));
    const e = await run(w.worldId, (tx, wl) => soc.createElection(tx, wl, { institutionId: inst.id, role: "mayor" }));
    const a = w.one("resident"), b = w.one("workshop_owner"), bad = w.one("supply_owner");
    await db.update(s.citizens).set({ status: "suspended" }).where(eq(s.citizens.id, bad.id));
    const regC = (id: string) => run(w.worldId, (tx, wl) => soc.registerCandidate(tx, wl, { electionId: e.electionId, citizenId: id, platform: "A platform with enough detail." }));
    expect(await errCode(regC(bad.id))).toBe("CITIZEN_INACTIVE");
    const ca = await regC(a.id); const cb = await regC(b.id);
    expect(await errCode(regC(a.id))).toBe("ALREADY_REGISTERED");
    expect(await errCode(run(w.worldId, (tx, wl) => soc.castVote(tx, wl, { electionId: e.electionId, citizenId: a.id, candidateId: ca.candidateId })))).toBe("INVALID_PHASE");
    await T(w.worldId, 2 * 1440);
    expect(await errCode(regC(w.one("mayor").id))).toBe("INVALID_PHASE");
    await T(w.worldId, 2 * 1440);
    const voters = w.citizens.filter((c) => c.id !== bad.id);
    for (const [i, v] of voters.entries()) await run(w.worldId, (tx, wl) => soc.castVote(tx, wl, { electionId: e.electionId, citizenId: v.id, candidateId: i < 6 ? ca.candidateId : cb.candidateId }));
    expect(await errCode(run(w.worldId, (tx, wl) => soc.castVote(tx, wl, { electionId: e.electionId, citizenId: a.id, candidateId: cb.candidateId })))).toBe("ALREADY_VOTED");
    expect(["CITIZEN_INACTIVE", "NOT_ELIGIBLE_VOTER"]).toContain(await errCode(run(w.worldId, (tx, wl) => soc.castVote(tx, wl, { electionId: e.electionId, citizenId: bad.id, candidateId: cb.candidateId }))));
    const cols = await db.execute(sql`select column_name from information_schema.columns where table_name = 'ballots'`);
    expect(cols.rows.map((r) => r.column_name)).not.toContain("citizen_id");
    const vc = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'election.vote_cast'`);
    expect(vc.every((x) => !JSON.stringify(x.payload).includes(ca.candidateId))).toBe(true);
    await T(w.worldId, 1440);
    const [el] = await db.select().from(s.elections).where(eq(s.elections.id, e.electionId));
    const res = el.result as { tally: { votes: number }[]; totalBallots: number; winnerCitizenId: string; tieBreak: boolean; tallyHash: string };
    expect(el.status).toBe("certified"); expect(res.totalBallots).toBe(11); expect(res.tally.reduce((x, t) => x + t.votes, 0)).toBe(11);
    expect(res.tieBreak).toBe(false); expect(res.winnerCitizenId).toBe(a.id); expect(res.tallyHash).toHaveLength(64);
    const roles = await db.select().from(s.institutionRoles).where(and(eq(s.institutionRoles.institutionId, inst.id), eq(s.institutionRoles.role, "mayor")));
    expect(roles.filter((r) => r.status === "active").map((r) => r.citizenId)).toEqual([a.id]);
    expect(roles.filter((r) => r.status === "ended")).toHaveLength(1);
    // challenge: wrong authority rejected, valid authority can void the election (never edit votes)
    const ch = await run(w.worldId, (tx, wl) => soc.fileChallenge(tx, wl, { electionId: e.electionId, challengerId: b.id, grounds: "Alleged irregularity in the voter roll." }));
    expect(await errCode(run(w.worldId, (tx, wl) => soc.resolveChallenge(tx, wl, { challengeId: ch.challengeId, resolverId: w.one("resident").id, upheld: true, resolution: "no authority" })))).toBe("NOT_AUTHORIZED");
    await run(w.worldId, (tx, wl) => soc.resolveChallenge(tx, wl, { challengeId: ch.challengeId, resolverId: w.one("election_officer").id, upheld: true, resolution: "Roll irregularity confirmed." }));
    const [el2] = await db.select().from(s.elections).where(eq(s.elections.id, e.electionId)); expect(el2.status).toBe("voided");
    expect((await db.select().from(s.ballots).where(eq(s.ballots.electionId, e.electionId)))).toHaveLength(11);
    expect((await verifyEvents(w.worldId)).ok).toBe(true);
  });
  it("voids an election with no candidates and forbids parallel elections for one office", async () => {
    const w = await freshWorld(12); const [inst] = await db.select().from(s.institutions).where(and(eq(s.institutions.worldId, w.worldId), eq(s.institutions.key, "city_hall")));
    const e = await run(w.worldId, (tx, wl) => soc.createElection(tx, wl, { institutionId: inst.id, role: "mayor" }));
    expect(await errCode(run(w.worldId, (tx, wl) => soc.createElection(tx, wl, { institutionId: inst.id, role: "mayor" })))).toBe("ELECTION_IN_PROGRESS");
    await T(w.worldId, 2 * 1440);
    expect((await db.select().from(s.elections).where(eq(s.elections.id, e.electionId)))[0].status).toBe("voided");
  });
});

describe("property, rental, households", () => {
  it("validates seller title, funds and atomically swaps payment and title; failed sale changes nothing", async () => {
    const w = await freshWorld(12);
    const [t] = await db.select().from(s.propertyTitles).where(and(eq(s.propertyTitles.worldId, w.worldId), eq(s.propertyTitles.status, "active"))).limit(1);
    const owner = t.ownerId, buyer = w.citizens.find((c) => c.id !== owner)!, stranger = w.citizens.find((c) => c.id !== owner && c.id !== buyer.id)!;
    const sell = (sellerId: string, price: number, buyerId = buyer.id) => run(w.worldId, (tx, wl) => soc.transferProperty(tx, wl, { propertyId: t.propertyId, sellerId, buyerId, priceMinor: price }));
    expect(await errCode(sell(stranger.id, 100))).toBe("NOT_OWNER");
    const [ob, bb] = [await walletBal(w.worldId, "citizen", owner), await walletBal(w.worldId, "citizen", buyer.id)];
    expect(await errCode(sell(owner, 999_999_999))).toBe("INSUFFICIENT_FUNDS");
    expect(await walletBal(w.worldId, "citizen", owner)).toBe(ob); expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(bb);
    expect((await db.select().from(s.propertyTitles).where(and(eq(s.propertyTitles.propertyId, t.propertyId), eq(s.propertyTitles.status, "active"))))[0].ownerId).toBe(owner);
    await sell(owner, 1000);
    expect(await walletBal(w.worldId, "citizen", owner)).toBe(ob + 1000); expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(bb - 1000);
    const titles = await db.select().from(s.propertyTitles).where(eq(s.propertyTitles.propertyId, t.propertyId));
    expect(titles.filter((x) => x.status === "active")).toHaveLength(1); expect(titles.find((x) => x.status === "active")!.ownerId).toBe(buyer.id);
    expect(await errCode(sell(owner, 1000))).toBe("NOT_OWNER");
  });
  it("database rejects conflicting active titles; rental is not ownership and blocks sale", async () => {
    const w = await freshWorld(12);
    const [t] = await db.select().from(s.propertyTitles).where(and(eq(s.propertyTitles.worldId, w.worldId), eq(s.propertyTitles.status, "active"))).limit(1);
    const other = w.citizens.find((c) => c.id !== t.ownerId)!;
    await expect(db.insert(s.propertyTitles).values({ worldId: w.worldId, propertyId: t.propertyId, ownerType: "citizen", ownerId: other.id, acquiredAt: new Date(), basis: "fraud" })).rejects.toThrow();
    const rent = await run(w.worldId, (tx, wl) => soc.startRental(tx, wl, { propertyId: t.propertyId, landlordId: t.ownerId, tenantId: other.id, rentMinor: 300 }));
    expect((await db.select().from(s.propertyTitles).where(and(eq(s.propertyTitles.propertyId, t.propertyId), eq(s.propertyTitles.status, "active"))))[0].ownerId).toBe(t.ownerId);
    expect(await errCode(run(w.worldId, (tx, wl) => soc.startRental(tx, wl, { propertyId: t.propertyId, landlordId: other.id, tenantId: t.ownerId, rentMinor: 1 })))).toBe("NOT_OWNER");
    expect(await errCode(run(w.worldId, (tx, wl) => soc.startRental(tx, wl, { propertyId: t.propertyId, landlordId: t.ownerId, tenantId: w.citizens.find((c) => c.id !== t.ownerId && c.id !== other.id)!.id, rentMinor: 1 })))).toBe("ALREADY_RENTED");
    expect(await errCode(run(w.worldId, (tx, wl) => soc.transferProperty(tx, wl, { propertyId: t.propertyId, sellerId: t.ownerId, buyerId: other.id, priceMinor: 10 })))).toBe("PROPERTY_ENCUMBERED");
    const b = await walletBal(w.worldId, "citizen", other.id); await T(w.worldId, 7 * 1440); await T(w.worldId, 7 * 1440); await T(w.worldId, 7 * 1440); await T(w.worldId, 7 * 1440); await T(w.worldId, 7 * 1440);
    expect(await walletBal(w.worldId, "citizen", other.id)).toBeLessThan(b);
    await run(w.worldId, (tx, wl) => soc.endRental(tx, wl, rent.rentalId, "end of term"));
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
  });
  it("households and relationships need explicit participants and confirmation; nothing is auto-assigned", async () => {
    const w = await freshWorld(12);
    expect((await db.select().from(s.relationships).where(eq(s.relationships.worldId, w.worldId)))).toHaveLength(0);
    expect((await db.select().from(s.households).where(eq(s.households.worldId, w.worldId)))).toHaveLength(0);
    const [a, b, c] = w.citizens;
    await run(w.worldId, (tx, wl) => soc.createHousehold(tx, wl, { name: "H1", memberIds: [a.id, b.id] }));
    expect(await errCode(run(w.worldId, (tx, wl) => soc.createHousehold(tx, wl, { name: "H2", memberIds: [b.id, c.id] })))).toBe("ALREADY_IN_HOUSEHOLD");
    const r = await run(w.worldId, (tx, wl) => soc.proposeRelationship(tx, wl, { aId: a.id, bId: c.id, type: "friend", provenance: "citizen_action" }));
    expect(r.status).toBe("proposed");
    expect(await errCode(run(w.worldId, (tx, wl) => soc.respondRelationship(tx, wl, { relationshipId: r.relationshipId, citizenId: a.id, accept: true })))).toBe("NOT_AUTHORIZED");
    expect((await run(w.worldId, (tx, wl) => soc.respondRelationship(tx, wl, { relationshipId: r.relationshipId, citizenId: c.id, accept: true }))).status).toBe("active");
    expect(await errCode(run(w.worldId, (tx, wl) => soc.proposeRelationship(tx, wl, { aId: c.id, bId: a.id, type: "friend", provenance: "x" })))).toBe("RELATIONSHIP_EXISTS");
  });
});
