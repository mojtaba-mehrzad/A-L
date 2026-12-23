// Society: property & rentals, households, relationships, communication, institutions and elections.
import { and, asc, count, eq, inArray, lte, sql } from "drizzle-orm";
import * as s from "@/db/schema";
import { AppError, addDays, canonical, detId, emit, requireCitizen, sha256, type Tx, type W } from "./core";
import { postLedger, walletOf } from "./economy";
import { remember } from "./memory";

// ───────── property ─────────
export async function createProperty(tx: Tx, w: W, i: { name: string; kind: "residential" | "commercial" | "land"; ownerCitizenId?: string; locationId?: string }) {
  const [p] = await tx.insert(s.properties).values({ worldId: w.id, name: i.name, kind: i.kind, locationId: i.locationId }).returning();
  let titleId: string | null = null;
  if (i.ownerCitizenId) {
    await requireCitizen(tx, w.id, i.ownerCitizenId);
    const [t] = await tx.insert(s.propertyTitles).values({ worldId: w.id, propertyId: p.id, ownerType: "citizen", ownerId: i.ownerCitizenId, acquiredAt: w.simulatedAt, basis: "initial_allocation" }).returning();
    titleId = t.id;
  }
  const ev = await emit(tx, w, { type: "property.created", payload: { propertyId: p.id, name: i.name, initialOwner: i.ownerCitizenId ?? null, basis: "initial_allocation" } });
  return { propertyId: p.id, titleId, eventId: ev.id };
}
async function activeTitle(tx: Tx, propertyId: string) {
  const [t] = await tx.select().from(s.propertyTitles).where(and(eq(s.propertyTitles.propertyId, propertyId), eq(s.propertyTitles.status, "active"))).for("update");
  return t;
}
/** Sale: valid seller title + funds + atomic payment/title swap. Any failure rolls back both. */
export async function transferProperty(tx: Tx, w: W, i: { propertyId: string; sellerId: string; buyerId: string; priceMinor: number }) {
  if (!Number.isInteger(i.priceMinor) || i.priceMinor < 1) throw new AppError("INVALID_AMOUNT", "Price must be a positive integer");
  if (i.sellerId === i.buyerId) throw new AppError("INVALID_PARTIES", "Seller and buyer must differ", 422);
  const [p] = await tx.select().from(s.properties).where(and(eq(s.properties.id, i.propertyId), eq(s.properties.worldId, w.id)));
  if (!p) throw new AppError("PROPERTY_NOT_FOUND", "Property not found", 404);
  await requireCitizen(tx, w.id, i.sellerId); await requireCitizen(tx, w.id, i.buyerId);
  const t = await activeTitle(tx, p.id);
  if (!t || t.ownerType !== "citizen" || t.ownerId !== i.sellerId) throw new AppError("NOT_OWNER", "Seller does not hold the active title", 403);
  const [rent] = await tx.select({ id: s.rentalContracts.id }).from(s.rentalContracts).where(and(eq(s.rentalContracts.propertyId, p.id), eq(s.rentalContracts.status, "active")));
  if (rent) throw new AppError("PROPERTY_ENCUMBERED", "An active rental contract must end before sale (v0.2 rule)", 409);
  const bw = await walletOf(tx, w.id, "citizen", i.buyerId); const sw = await walletOf(tx, w.id, "citizen", i.sellerId);
  const txId = await postLedger(tx, w, { kind: "property_sale", memo: `Sale of ${p.name}`, entries: [{ walletId: bw.id, amount: -i.priceMinor }, { walletId: sw.id, amount: i.priceMinor }] });
  const [tr] = await tx.insert(s.propertyTransfers).values({ worldId: w.id, propertyId: p.id, sellerId: i.sellerId, buyerId: i.buyerId, priceMinor: i.priceMinor, transactionId: txId, simulatedAt: w.simulatedAt }).returning();
  await tx.update(s.propertyTitles).set({ status: "superseded" }).where(eq(s.propertyTitles.id, t.id));
  await tx.insert(s.propertyTitles).values({ worldId: w.id, propertyId: p.id, ownerType: "citizen", ownerId: i.buyerId, acquiredAt: w.simulatedAt, transferId: tr.id, basis: "sale" });
  const ev = await emit(tx, w, { type: "property.transferred", payload: { propertyId: p.id, transferId: tr.id, sellerId: i.sellerId, buyerId: i.buyerId, priceMinor: i.priceMinor, transactionId: txId } });
  await remember(tx, w, i.buyerId, { content: `Bought property ${p.name} for ${i.priceMinor}.`, eventIds: [ev.id], importance: 4 });
  await remember(tx, w, i.sellerId, { content: `Sold property ${p.name} for ${i.priceMinor}.`, eventIds: [ev.id], importance: 4 });
  return { transferId: tr.id, transactionId: txId, eventId: ev.id };
}
export async function startRental(tx: Tx, w: W, i: { propertyId: string; landlordId: string; tenantId: string; rentMinor: number }) {
  const t = await activeTitle(tx, i.propertyId);
  if (!t || t.ownerType !== "citizen" || t.ownerId !== i.landlordId) throw new AppError("NOT_OWNER", "Only the title holder can let the property", 403);
  await requireCitizen(tx, w.id, i.tenantId); await requireCitizen(tx, w.id, i.landlordId);
  if (i.tenantId === i.landlordId) throw new AppError("INVALID_PARTIES", "Tenant must differ from landlord", 422);
  if (!Number.isInteger(i.rentMinor) || i.rentMinor < 1) throw new AppError("INVALID_AMOUNT", "Rent must be positive");
  const [ex] = await tx.select({ id: s.rentalContracts.id }).from(s.rentalContracts).where(and(eq(s.rentalContracts.propertyId, i.propertyId), eq(s.rentalContracts.status, "active")));
  if (ex) throw new AppError("ALREADY_RENTED", "Property already has an active rental", 409);
  const [r] = await tx.insert(s.rentalContracts).values({ worldId: w.id, propertyId: i.propertyId, landlordId: i.landlordId, tenantId: i.tenantId, rentMinor: i.rentMinor, startedAt: w.simulatedAt, nextRentAt: addDays(w.simulatedAt, 30) }).returning();
  const ev = await emit(tx, w, { type: "rental.started", payload: { rentalId: r.id, propertyId: i.propertyId, tenantId: i.tenantId, rentMinor: i.rentMinor, note: "Rental grants occupancy only; title is unchanged." } });
  return { rentalId: r.id, eventId: ev.id };
}
export async function endRental(tx: Tx, w: W, rentalId: string, reason: string) {
  const [r] = await tx.select().from(s.rentalContracts).where(and(eq(s.rentalContracts.id, rentalId), eq(s.rentalContracts.worldId, w.id))).for("update");
  if (!r || r.status !== "active") throw new AppError("INVALID_TRANSITION", "No active rental with that id", 409);
  await tx.update(s.rentalContracts).set({ status: "ended", endedAt: w.simulatedAt }).where(eq(s.rentalContracts.id, r.id));
  const ev = await emit(tx, w, { type: "rental.ended", payload: { rentalId: r.id, reason } });
  return { eventId: ev.id };
}
export async function collectRent(tx: Tx, w: W, limit = 50) {
  const due = await tx.select().from(s.rentalContracts).where(and(eq(s.rentalContracts.worldId, w.id), eq(s.rentalContracts.status, "active"), lte(s.rentalContracts.nextRentAt, w.simulatedAt))).orderBy(asc(s.rentalContracts.nextRentAt)).limit(limit).for("update", { skipLocked: true });
  let paid = 0, unpaid = 0;
  for (const r of due) {
    try {
      const tw = await walletOf(tx, w.id, "citizen", r.tenantId); const lw = await walletOf(tx, w.id, "citizen", r.landlordId);
      const txId = await postLedger(tx, w, { kind: "rent", memo: "Monthly rent", entries: [{ walletId: tw.id, amount: -r.rentMinor }, { walletId: lw.id, amount: r.rentMinor }] });
      await emit(tx, w, { type: "rental.rent_paid", payload: { rentalId: r.id, amountMinor: r.rentMinor, transactionId: txId } });
      await tx.update(s.rentalContracts).set({ nextRentAt: addDays(r.nextRentAt, 30) }).where(eq(s.rentalContracts.id, r.id)); paid++;
    } catch (e) {
      if (!(e instanceof AppError) || e.code !== "INSUFFICIENT_FUNDS") throw e;
      await emit(tx, w, { type: "rental.rent_unpaid", payload: { rentalId: r.id, tenantId: r.tenantId, amountMinor: r.rentMinor } });
      await tx.update(s.rentalContracts).set({ nextRentAt: addDays(w.simulatedAt, 1) }).where(eq(s.rentalContracts.id, r.id)); unpaid++;
    }
  }
  return { paid, unpaid };
}

// ───────── households & relationships ─────────
export async function createHousehold(tx: Tx, w: W, i: { name: string; memberIds: string[]; residencePropertyId?: string }) {
  if (!i.memberIds.length) throw new AppError("INVALID_HOUSEHOLD", "A household needs at least one member", 422);
  for (const m of i.memberIds) await requireCitizen(tx, w.id, m);
  const [h] = await tx.insert(s.households).values({ worldId: w.id, name: i.name, residencePropertyId: i.residencePropertyId, createdSimAt: w.simulatedAt }).returning();
  for (const m of new Set(i.memberIds)) {
    const [ex] = await tx.select({ id: s.householdMembers.id }).from(s.householdMembers).where(and(eq(s.householdMembers.citizenId, m), sql`${s.householdMembers.leftAt} is null`));
    if (ex) throw new AppError("ALREADY_IN_HOUSEHOLD", "A member already belongs to a household", 409);
    await tx.insert(s.householdMembers).values({ worldId: w.id, householdId: h.id, citizenId: m, joinedAt: w.simulatedAt });
  }
  const ev = await emit(tx, w, { type: "household.created", payload: { householdId: h.id, name: i.name, memberIds: [...new Set(i.memberIds)], note: "Membership does not share assets or memories automatically." } });
  return { householdId: h.id, eventId: ev.id };
}
export async function leaveHousehold(tx: Tx, w: W, citizenId: string) {
  const r = await tx.update(s.householdMembers).set({ leftAt: w.simulatedAt }).where(and(eq(s.householdMembers.citizenId, citizenId), eq(s.householdMembers.worldId, w.id), sql`${s.householdMembers.leftAt} is null`)).returning();
  if (!r.length) throw new AppError("NOT_IN_HOUSEHOLD", "Citizen is not in a household", 409);
  const ev = await emit(tx, w, { type: "household.member_left", payload: { citizenId, householdId: r[0].householdId } });
  return { eventId: ev.id };
}
const UNILATERAL = ["rival", "colleague", "neighbor", "employer_employee"];
export async function proposeRelationship(tx: Tx, w: W, i: { aId: string; bId: string; type: string; provenance: string; visibility?: "public" | "restricted" }) {
  if (i.aId === i.bId) throw new AppError("INVALID_PARTIES", "Relationship needs two different citizens", 422);
  await requireCitizen(tx, w.id, i.aId); await requireCitizen(tx, w.id, i.bId);
  const [ex] = await tx.select({ id: s.relationships.id }).from(s.relationships).where(and(eq(s.relationships.worldId, w.id), eq(s.relationships.type, i.type), inArray(s.relationships.status, ["proposed", "active"]), sql`(${s.relationships.aId} = ${i.aId} and ${s.relationships.bId} = ${i.bId}) or (${s.relationships.aId} = ${i.bId} and ${s.relationships.bId} = ${i.aId})`));
  if (ex) throw new AppError("RELATIONSHIP_EXISTS", "Relationship already exists", 409);
  const active = UNILATERAL.includes(i.type);
  const [r] = await tx.insert(s.relationships).values({ worldId: w.id, aId: i.aId, bId: i.bId, type: i.type, status: active ? "active" : "proposed", visibility: i.visibility ?? "public", provenance: i.provenance, confirmedByB: active, startedAt: active ? w.simulatedAt : null, history: [{ at: w.simulatedAt.toISOString(), action: "proposed", by: i.aId }] }).returning();
  const ev = await emit(tx, w, { type: "relationship.proposed", visibility: i.visibility ?? "public", payload: { relationshipId: r.id, aId: i.aId, bId: i.bId, type: i.type, provenance: i.provenance } });
  return { relationshipId: r.id, status: r.status, eventId: ev.id };
}
export async function respondRelationship(tx: Tx, w: W, i: { relationshipId: string; citizenId: string; accept: boolean } ) {
  const [r] = await tx.select().from(s.relationships).where(and(eq(s.relationships.id, i.relationshipId), eq(s.relationships.worldId, w.id))).for("update");
  if (!r) throw new AppError("RELATIONSHIP_NOT_FOUND", "Relationship not found", 404);
  if (r.status !== "proposed") throw new AppError("INVALID_TRANSITION", `Relationship is ${r.status}`, 409);
  if (r.bId !== i.citizenId) throw new AppError("NOT_AUTHORIZED", "Only the other party can confirm", 403);
  const status = i.accept ? "active" : "ended";
  await tx.update(s.relationships).set({ status, confirmedByB: i.accept, startedAt: i.accept ? w.simulatedAt : null, endedAt: i.accept ? null : w.simulatedAt, history: sql`${s.relationships.history} || ${JSON.stringify([{ at: w.simulatedAt.toISOString(), action: i.accept ? "confirmed" : "declined", by: i.citizenId }])}::jsonb` }).where(eq(s.relationships.id, r.id));
  const ev = await emit(tx, w, { type: i.accept ? "relationship.confirmed" : "relationship.declined", visibility: r.visibility as "public" | "restricted", payload: { relationshipId: r.id, type: r.type } });
  return { status, eventId: ev.id };
}
export async function endRelationship(tx: Tx, w: W, i: { relationshipId: string; citizenId: string }) {
  const [r] = await tx.select().from(s.relationships).where(and(eq(s.relationships.id, i.relationshipId), eq(s.relationships.worldId, w.id))).for("update");
  if (!r || r.status !== "active") throw new AppError("INVALID_TRANSITION", "No active relationship", 409);
  if (![r.aId, r.bId].includes(i.citizenId)) throw new AppError("NOT_AUTHORIZED", "Not a participant", 403);
  await tx.update(s.relationships).set({ status: "ended", endedAt: w.simulatedAt, history: sql`${s.relationships.history} || ${JSON.stringify([{ at: w.simulatedAt.toISOString(), action: "ended", by: i.citizenId }])}::jsonb` }).where(eq(s.relationships.id, r.id));
  const ev = await emit(tx, w, { type: "relationship.ended", visibility: r.visibility as "public" | "restricted", payload: { relationshipId: r.id } });
  return { eventId: ev.id };
}

// ───────── communication ─────────
export async function sendMessage(tx: Tx, w: W, i: { senderCitizenId: string; kind: "private" | "public_post" | "discussion" | "announcement"; recipientIds?: string[]; subject?: string; body: string; institutionId?: string }) {
  await requireCitizen(tx, w.id, i.senderCitizenId);
  if (!i.body.trim() || i.body.length > 4000) throw new AppError("INVALID_MESSAGE", "Body must be 1..4000 characters", 422);
  const rec = [...new Set(i.recipientIds ?? [])];
  if (i.kind === "private") {
    if (!rec.length || rec.length > 10 || rec.includes(i.senderCitizenId)) throw new AppError("INVALID_RECIPIENTS", "Private messages need 1..10 other recipients", 422);
    for (const r of rec) await requireCitizen(tx, w.id, r);
  }
  if (i.kind === "announcement") {
    if (!i.institutionId) throw new AppError("INVALID_MESSAGE", "Announcements require an institution", 422);
    const [r] = await tx.select({ id: s.institutionRoles.id }).from(s.institutionRoles).where(and(eq(s.institutionRoles.institutionId, i.institutionId), eq(s.institutionRoles.citizenId, i.senderCitizenId), eq(s.institutionRoles.status, "active")));
    if (!r) throw new AppError("NOT_AUTHORIZED", "Only institution role holders can announce", 403);
  }
  const visibility = i.kind === "private" ? "private" : "public";
  const [m] = await tx.insert(s.messages).values({ worldId: w.id, senderType: "citizen", senderId: i.senderCitizenId, kind: i.kind, recipientIds: i.kind === "private" ? rec : [], subject: i.subject, body: i.body, visibility, simulatedAt: w.simulatedAt }).returning();
  // Private message bodies never enter the event ledger payload; the public/private feed only sees metadata.
  const ev = await emit(tx, w, { type: "message.sent", visibility, payload: visibility === "public" ? { messageId: m.id, kind: i.kind, subject: i.subject ?? null, body: i.body.slice(0, 280) } : { messageId: m.id, kind: i.kind, recipientCount: rec.length } });
  return { messageId: m.id, eventId: ev.id };
}

// ───────── institutions & roles ─────────
export async function appointRole(tx: Tx, w: W, i: { institutionId: string; citizenId: string; role: string; termDays?: number; source?: "seed_rule" | "appointment" }) {
  await requireCitizen(tx, w.id, i.citizenId);
  const [inst] = await tx.select().from(s.institutions).where(and(eq(s.institutions.id, i.institutionId), eq(s.institutions.worldId, w.id)));
  if (!inst || inst.status !== "active") throw new AppError("INSTITUTION_NOT_FOUND", "Institution not found or inactive", 404);
  const [ex] = await tx.select({ id: s.institutionRoles.id }).from(s.institutionRoles).where(and(eq(s.institutionRoles.institutionId, inst.id), eq(s.institutionRoles.citizenId, i.citizenId), eq(s.institutionRoles.role, i.role), eq(s.institutionRoles.status, "active")));
  if (ex) throw new AppError("ROLE_EXISTS", "Citizen already holds this role", 409);
  const [r] = await tx.insert(s.institutionRoles).values({ worldId: w.id, institutionId: inst.id, citizenId: i.citizenId, role: i.role, source: i.source ?? "appointment", startedAt: w.simulatedAt, termEndsAt: i.termDays ? addDays(w.simulatedAt, i.termDays) : null }).returning();
  const ev = await emit(tx, w, { type: "institution.role_assigned", payload: { roleId: r.id, institutionId: inst.id, citizenId: i.citizenId, role: i.role, source: i.source ?? "appointment" } });
  await remember(tx, w, i.citizenId, { content: `Became ${i.role} of ${inst.name}.`, eventIds: [ev.id], importance: 5 });
  return { roleId: r.id, eventId: ev.id };
}
export async function endRole(tx: Tx, w: W, roleId: string, reason: string) {
  const [r] = await tx.select().from(s.institutionRoles).where(and(eq(s.institutionRoles.id, roleId), eq(s.institutionRoles.worldId, w.id))).for("update");
  if (!r || r.status !== "active") throw new AppError("INVALID_TRANSITION", "No active role", 409);
  await tx.update(s.institutionRoles).set({ status: "ended", endedAt: w.simulatedAt, endReason: reason }).where(eq(s.institutionRoles.id, r.id));
  const ev = await emit(tx, w, { type: "institution.role_ended", payload: { roleId: r.id, citizenId: r.citizenId, reason } });
  return { eventId: ev.id };
}

// ───────── elections ─────────
type Rules = { rulesVersion: number; candidate: { mustBeActive: boolean; minReputation: number; noUnpaidPenalty: boolean }; voter: { mustBeActive: boolean }; tieBreak: string };
export async function createElection(tx: Tx, w: W, i: { institutionId: string; role: string; registrationDays?: number; campaignDays?: number; votingDays?: number; termDays?: number; minReputation?: number }) {
  const [inst] = await tx.select().from(s.institutions).where(and(eq(s.institutions.id, i.institutionId), eq(s.institutions.worldId, w.id)));
  if (!inst) throw new AppError("INSTITUTION_NOT_FOUND", "Institution not found", 404);
  const [open] = await tx.select({ id: s.elections.id }).from(s.elections).where(and(eq(s.elections.institutionId, inst.id), eq(s.elections.role, i.role), inArray(s.elections.status, ["registration", "campaign", "voting"])));
  if (open) throw new AppError("ELECTION_IN_PROGRESS", "An election for this office is already in progress", 409);
  const rules: Rules = { rulesVersion: 1, candidate: { mustBeActive: true, minReputation: i.minReputation ?? -100, noUnpaidPenalty: true }, voter: { mustBeActive: true }, tieBreak: "seeded_draw(electionId,candidateId)" };
  const r1 = addDays(w.simulatedAt, i.registrationDays ?? 2), r2 = addDays(r1, i.campaignDays ?? 2), r3 = addDays(r2, i.votingDays ?? 1);
  const [e] = await tx.insert(s.elections).values({ worldId: w.id, institutionId: inst.id, role: i.role, eligibilityRules: rules, registrationEndsAt: r1, campaignEndsAt: r2, votingEndsAt: r3, termDays: i.termDays ?? 90, createdSimAt: w.simulatedAt }).returning();
  for (const [ph, at] of [["campaign", r1], ["voting", r2], ["certify", r3]] as const)
    await tx.insert(s.scheduledEvents).values({ worldId: w.id, dueAt: at, kind: "election.phase", payload: { electionId: e.id, phase: ph }, dedupeKey: `election:${e.id}:${ph}` });
  const ev = await emit(tx, w, { type: "election.created", payload: { electionId: e.id, institution: inst.name, role: i.role, rules, registrationEndsAt: r1.toISOString(), campaignEndsAt: r2.toISOString(), votingEndsAt: r3.toISOString() } });
  return { electionId: e.id, eventId: ev.id };
}
export async function registerCandidate(tx: Tx, w: W, i: { electionId: string; citizenId: string; platform: string }) {
  const [e] = await tx.select().from(s.elections).where(and(eq(s.elections.id, i.electionId), eq(s.elections.worldId, w.id))).for("update");
  if (!e) throw new AppError("ELECTION_NOT_FOUND", "Election not found", 404);
  if (e.status !== "registration") throw new AppError("INVALID_PHASE", `Candidate registration is closed (election is ${e.status})`, 409);
  const c = await requireCitizen(tx, w.id, i.citizenId);
  const rules = e.eligibilityRules as Rules;
  if (c.reputation < rules.candidate.minReputation) throw new AppError("INELIGIBLE_CANDIDATE", "Reputation below the eligibility threshold", 422);
  if (rules.candidate.noUnpaidPenalty) {
    const unpaid = await tx.select({ id: s.adjudications.id }).from(s.adjudications).innerJoin(s.cases, eq(s.cases.id, s.adjudications.caseId)).where(and(eq(s.cases.respondentId, c.id), eq(s.adjudications.penaltyStatus, "unpaid")));
    if (unpaid.length) throw new AppError("INELIGIBLE_CANDIDATE", "Citizen has an unpaid legal penalty", 422);
  }
  if (i.platform.trim().length < 10) throw new AppError("INVALID_PLATFORM", "Platform statement required (min 10 chars)", 422);
  const [cand] = await tx.insert(s.electionCandidates).values({ worldId: w.id, electionId: e.id, citizenId: c.id, platform: i.platform }).onConflictDoNothing().returning();
  if (!cand) throw new AppError("ALREADY_REGISTERED", "Already registered", 409);
  const ev = await emit(tx, w, { type: "election.candidate_registered", payload: { electionId: e.id, candidateId: cand.id, citizenId: c.id } });
  return { candidateId: cand.id, eventId: ev.id };
}
export async function castVote(tx: Tx, w: W, i: { electionId: string; citizenId: string; candidateId: string }) {
  const [e] = await tx.select().from(s.elections).where(and(eq(s.elections.id, i.electionId), eq(s.elections.worldId, w.id)));
  if (!e) throw new AppError("ELECTION_NOT_FOUND", "Election not found", 404);
  if (e.status !== "voting") throw new AppError("INVALID_PHASE", `Voting is not open (election is ${e.status})`, 409);
  await requireCitizen(tx, w.id, i.citizenId);
  const [cand] = await tx.select().from(s.electionCandidates).where(and(eq(s.electionCandidates.id, i.candidateId), eq(s.electionCandidates.electionId, e.id)));
  if (!cand) throw new AppError("CANDIDATE_NOT_FOUND", "Candidate not in this election", 404);
  // Duplicate prevention: atomic flip of the voter-roll flag (snapshot taken at voting start).
  const flipped = await tx.update(s.electionVoters).set({ voted: true }).where(and(eq(s.electionVoters.electionId, e.id), eq(s.electionVoters.citizenId, i.citizenId), eq(s.electionVoters.voted, false))).returning({ id: s.electionVoters.id });
  if (!flipped.length) {
    const [v] = await tx.select().from(s.electionVoters).where(and(eq(s.electionVoters.electionId, e.id), eq(s.electionVoters.citizenId, i.citizenId)));
    throw new AppError(v ? "ALREADY_VOTED" : "NOT_ELIGIBLE_VOTER", v ? "Already voted" : "Not on the voter roll snapshot", v ? 409 : 403);
  }
  await tx.insert(s.ballots).values({ worldId: w.id, electionId: e.id, candidateId: cand.id }); // no voter link: secret ballot
  const ev = await emit(tx, w, { type: "election.vote_cast", actorType: "citizen", actorId: i.citizenId, payload: { electionId: e.id, note: "participation recorded; choice is secret" } });
  return { eventId: ev.id };
}
export async function advanceElection(tx: Tx, w: W, electionId: string, phase: string) {
  const [e] = await tx.select().from(s.elections).where(eq(s.elections.id, electionId)).for("update");
  if (!e) return { skipped: true };
  const cands = await tx.select().from(s.electionCandidates).where(eq(s.electionCandidates.electionId, e.id));
  if (phase === "campaign" && e.status === "registration") {
    if (!cands.length) { await tx.update(s.elections).set({ status: "voided", result: { reason: "no candidates registered" } }).where(eq(s.elections.id, e.id)); await emit(tx, w, { type: "election.voided", payload: { electionId: e.id, reason: "no candidates" } }); return { voided: true }; }
    await tx.update(s.elections).set({ status: "campaign" }).where(eq(s.elections.id, e.id));
    await emit(tx, w, { type: "election.campaign_started", payload: { electionId: e.id, candidates: cands.length } });
  } else if (phase === "voting" && e.status === "campaign") {
    const voters = await tx.select({ id: s.citizens.id }).from(s.citizens).where(and(eq(s.citizens.worldId, w.id), eq(s.citizens.status, "active")));
    if (voters.length) await tx.insert(s.electionVoters).values(voters.map((v) => ({ worldId: w.id, electionId: e.id, citizenId: v.id })));
    await tx.update(s.elections).set({ status: "voting" }).where(eq(s.elections.id, e.id));
    await emit(tx, w, { type: "election.voting_started", payload: { electionId: e.id, eligibleVoters: voters.length, snapshotAt: w.simulatedAt.toISOString() } });
  } else if (phase === "certify" && e.status === "voting") {
    const tallyRows = await tx.select({ candidateId: s.ballots.candidateId, n: count() }).from(s.ballots).where(eq(s.ballots.electionId, e.id)).groupBy(s.ballots.candidateId);
    const tally = cands.map((c) => ({ candidateId: c.id, citizenId: c.citizenId, votes: tallyRows.find((t) => t.candidateId === c.id)?.n ?? 0 })).sort((a, b) => a.candidateId.localeCompare(b.candidateId));
    const total = tally.reduce((a, t) => a + t.votes, 0);
    const [{ n: eligible }] = await tx.select({ n: count() }).from(s.electionVoters).where(eq(s.electionVoters.electionId, e.id));
    if (total === 0) { await tx.update(s.elections).set({ status: "voided", result: { reason: "no ballots cast", tally } }).where(eq(s.elections.id, e.id)); await emit(tx, w, { type: "election.voided", payload: { electionId: e.id, reason: "no ballots cast" } }); return { voided: true }; }
    const max = Math.max(...tally.map((t) => t.votes));
    const leaders = tally.filter((t) => t.votes === max);
    const tieBreak = leaders.length > 1;
    const winner = [...leaders].sort((a, b) => detId(e.id, a.candidateId).localeCompare(detId(e.id, b.candidateId)))[0];
    const challengeEnds = addDays(w.simulatedAt, 3);
    const result = { tally, totalBallots: total, eligibleVoters: eligible, turnoutPct: Math.round((total * 100) / Math.max(1, eligible)), winnerCandidateId: winner.candidateId, winnerCitizenId: winner.citizenId, tieBreak, tallyHash: sha256(canonical(tally)), challengeWindowEndsAt: challengeEnds.toISOString() };
    await tx.update(s.elections).set({ status: "certified", result }).where(eq(s.elections.id, e.id));
    await tx.update(s.institutionRoles).set({ status: "ended", endedAt: w.simulatedAt, endReason: "replaced by election" }).where(and(eq(s.institutionRoles.institutionId, e.institutionId), eq(s.institutionRoles.role, e.role), eq(s.institutionRoles.status, "active")));
    await tx.insert(s.institutionRoles).values({ worldId: w.id, institutionId: e.institutionId, citizenId: winner.citizenId, role: e.role, source: "election", electionId: e.id, startedAt: w.simulatedAt, termEndsAt: addDays(w.simulatedAt, e.termDays) });
    const ev = await emit(tx, w, { type: "election.certified", payload: { electionId: e.id, role: e.role, winnerCitizenId: winner.citizenId, tally, tallyHash: result.tallyHash, turnoutPct: result.turnoutPct, tieBreak } });
    await remember(tx, w, winner.citizenId, { content: `Won the election for ${e.role}.`, eventIds: [ev.id], importance: 5, visibility: "public" });
  } else return { skipped: true };
  return { advanced: phase };
}
export async function fileChallenge(tx: Tx, w: W, i: { electionId: string; challengerId: string; grounds: string }) {
  const [e] = await tx.select().from(s.elections).where(and(eq(s.elections.id, i.electionId), eq(s.elections.worldId, w.id))).for("update");
  if (!e) throw new AppError("ELECTION_NOT_FOUND", "Election not found", 404);
  if (e.status !== "certified") throw new AppError("INVALID_PHASE", `Challenges apply to certified elections (is ${e.status})`, 409);
  const end = new Date((e.result as { challengeWindowEndsAt: string }).challengeWindowEndsAt);
  if (end < w.simulatedAt) throw new AppError("CHALLENGE_WINDOW_CLOSED", "Challenge window has closed", 409);
  await requireCitizen(tx, w.id, i.challengerId);
  if (i.grounds.trim().length < 10) throw new AppError("INVALID_GROUNDS", "Grounds required", 422);
  const [c] = await tx.insert(s.electionChallenges).values({ worldId: w.id, electionId: e.id, challengerId: i.challengerId, grounds: i.grounds, filedAt: w.simulatedAt }).returning();
  await tx.update(s.elections).set({ status: "challenged" }).where(eq(s.elections.id, e.id));
  const ev = await emit(tx, w, { type: "election.challenge_filed", payload: { electionId: e.id, challengeId: c.id } });
  return { challengeId: c.id, eventId: ev.id };
}
/** Resolution by an election-authority role holder; outcome can only void or confirm — never edit votes. */
export async function resolveChallenge(tx: Tx, w: W, i: { challengeId: string; resolverId: string; upheld: boolean; resolution: string }) {
  const [c] = await tx.select().from(s.electionChallenges).where(and(eq(s.electionChallenges.id, i.challengeId), eq(s.electionChallenges.worldId, w.id))).for("update");
  if (!c || c.status !== "filed") throw new AppError("INVALID_TRANSITION", "No open challenge", 409);
  const [auth] = await tx.select({ id: s.institutionRoles.id }).from(s.institutionRoles).innerJoin(s.institutions, eq(s.institutions.id, s.institutionRoles.institutionId)).where(and(eq(s.institutionRoles.citizenId, i.resolverId), eq(s.institutionRoles.status, "active"), eq(s.institutions.kind, "election_authority")));
  if (!auth) throw new AppError("NOT_AUTHORIZED", "Resolver must hold an election-authority role", 403);
  if (i.resolverId === c.challengerId) throw new AppError("CONFLICT_OF_INTEREST", "Challenger cannot resolve own challenge", 422);
  const [e] = await tx.select().from(s.elections).where(eq(s.elections.id, c.electionId)).for("update");
  const res = e.result as { winnerCitizenId: string };
  if (res.winnerCitizenId === i.resolverId) throw new AppError("CONFLICT_OF_INTEREST", "Winner cannot resolve a challenge to their own election", 422);
  await tx.update(s.electionChallenges).set({ status: i.upheld ? "upheld" : "dismissed", resolution: i.resolution }).where(eq(s.electionChallenges.id, c.id));
  if (i.upheld) {
    await tx.update(s.elections).set({ status: "voided" }).where(eq(s.elections.id, e.id));
    await tx.update(s.institutionRoles).set({ status: "ended", endedAt: w.simulatedAt, endReason: "election voided on challenge" }).where(and(eq(s.institutionRoles.electionId, e.id), eq(s.institutionRoles.status, "active")));
  } else await tx.update(s.elections).set({ status: "certified" }).where(eq(s.elections.id, e.id));
  const ev = await emit(tx, w, { type: "election.challenge_resolved", payload: { electionId: e.id, challengeId: c.id, upheld: i.upheld, resolverId: i.resolverId } });
  return { eventId: ev.id };
}
