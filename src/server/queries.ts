// Read models. Visibility is enforced HERE (server side): anonymous = public only; architect scope = everything.
import { and, asc, count, desc, eq, ilike, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { AppError } from "./core";
import { keyConfigured, usageToday } from "./gateway";
import { reconcileLedger, verifyEvents } from "./integrity";
import { marketView } from "./economy";

export type Scope = "public" | "architect";
const visFilter = (scope: Scope) => (scope === "architect" ? undefined : eq(s.events.visibility, "public"));

export async function overview(worldId: string, scope: Scope) {
  const [w] = await db.select().from(s.worlds).where(eq(s.worlds.id, worldId));
  const n = async (t: Parameters<typeof db.select>[0] extends never ? never : any, where?: any) => Number((await db.select({ c: count() }).from(t).where(where))[0].c);  
  const [cit, act, bus, cases, open, pend, ev] = await Promise.all([
    n(s.citizens, eq(s.citizens.worldId, worldId)), n(s.citizens, and(eq(s.citizens.worldId, worldId), eq(s.citizens.status, "active"))),
    n(s.businesses, and(eq(s.businesses.worldId, worldId), eq(s.businesses.status, "active"))), n(s.cases, and(eq(s.cases.worldId, worldId), sql`${s.cases.status} <> 'closed'`)),
    n(s.jobOpenings, and(eq(s.jobOpenings.worldId, worldId), eq(s.jobOpenings.status, "open"))), n(s.actionProposals, and(eq(s.actionProposals.worldId, worldId), eq(s.actionProposals.status, "pending_review"))),
    n(s.events, eq(s.events.worldId, worldId)),
  ]);
  const [bud] = await db.select().from(s.budgetPolicies).where(eq(s.budgetPolicies.worldId, worldId));
  const recent = await db.select({ seq: s.events.seq, type: s.events.type, simulatedAt: s.events.simulatedAt, actorType: s.events.actorType, id: s.events.id }).from(s.events).where(and(eq(s.events.worldId, worldId), visFilter(scope))).orderBy(desc(s.events.seq)).limit(12);
  return { world: { slug: w.slug, name: w.name, status: w.status, simulatedAt: w.simulatedAt, tickNo: w.tickNo, dataLabel: w.dataLabel, inferenceEnabled: w.inferenceEnabled, autonomyEnabled: w.autonomyEnabled, config: w.config, headHash: w.headHash },
    counts: { citizens: cit, activeCitizens: act, activeBusinesses: bus, openCases: cases, openJobs: open, pendingProposals: pend, events: ev }, budget: bud, recentEvents: recent };
}

export async function listCitizens(worldId: string, q: { q?: string; status?: string }) {
  const rows = await db.select().from(s.citizens).where(and(eq(s.citizens.worldId, worldId), q.status ? eq(s.citizens.status, q.status) : undefined, q.q ? ilike(s.citizens.name, `%${q.q}%`) : undefined)).orderBy(asc(s.citizens.key));
  const deps = await db.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.worldId, worldId), inArray(s.citizenDeployments.status, ["active", "paused"])));
  const wal = await db.select().from(s.wallets).where(and(eq(s.wallets.worldId, worldId), eq(s.wallets.ownerType, "citizen")));
  const roles = await db.select({ r: s.institutionRoles, i: s.institutions.name }).from(s.institutionRoles).innerJoin(s.institutions, eq(s.institutions.id, s.institutionRoles.institutionId)).where(and(eq(s.institutionRoles.worldId, worldId), eq(s.institutionRoles.status, "active")));
  return rows.map((c) => ({ ...c, deployment: deps.find((d) => d.citizenId === c.id) ? { id: deps.find((d) => d.citizenId === c.id)!.id, status: deps.find((d) => d.citizenId === c.id)!.status, identity: deps.find((d) => d.citizenId === c.id)!.identity } : null,
    balanceMinor: wal.find((x) => x.ownerId === c.id)?.balanceMinor ?? 0, roles: roles.filter((r) => r.r.citizenId === c.id).map((r) => `${r.r.role} @ ${r.i}`) }));
}

export async function citizenDetail(worldId: string, id: string, scope: Scope) {
  const [c] = await db.select().from(s.citizens).where(and(eq(s.citizens.id, id), eq(s.citizens.worldId, worldId)));
  if (!c) throw new AppError("CITIZEN_NOT_FOUND", "Citizen not found", 404);
  const memVis = scope === "architect" ? undefined : inArray(s.citizenMemories.visibility, ["public"]);
  const [wallet, skills, quals, deployments, contracts, goals, memories, obs, proposals, roles, rels, entries] = await Promise.all([
    db.select().from(s.wallets).where(and(eq(s.wallets.ownerType, "citizen"), eq(s.wallets.ownerId, id), eq(s.wallets.worldId, worldId))),
    db.select().from(s.citizenSkills).where(eq(s.citizenSkills.citizenId, id)), db.select().from(s.qualifications).where(eq(s.qualifications.citizenId, id)),
    db.select().from(s.citizenDeployments).where(eq(s.citizenDeployments.citizenId, id)).orderBy(desc(s.citizenDeployments.createdAt)),
    db.select().from(s.employmentContracts).where(eq(s.employmentContracts.citizenId, id)).orderBy(desc(s.employmentContracts.startedAt)),
    db.select().from(s.citizenGoals).where(eq(s.citizenGoals.citizenId, id)).orderBy(desc(s.citizenGoals.createdSimAt)),
    db.select().from(s.citizenMemories).where(and(eq(s.citizenMemories.citizenId, id), memVis)).orderBy(desc(s.citizenMemories.createdSimAt)).limit(50),
    scope === "architect" ? db.select().from(s.citizenObservations).where(eq(s.citizenObservations.citizenId, id)).orderBy(desc(s.citizenObservations.tickNo)).limit(1) : Promise.resolve([]),
    scope === "architect" ? db.select().from(s.actionProposals).where(eq(s.actionProposals.citizenId, id)).orderBy(desc(s.actionProposals.createdAt)).limit(20) : Promise.resolve([]),
    db.select({ r: s.institutionRoles, i: s.institutions.name }).from(s.institutionRoles).innerJoin(s.institutions, eq(s.institutions.id, s.institutionRoles.institutionId)).where(eq(s.institutionRoles.citizenId, id)),
    db.select().from(s.relationships).where(and(sql`(${s.relationships.aId} = ${id} or ${s.relationships.bId} = ${id})`, scope === "architect" ? undefined : eq(s.relationships.visibility, "public"))),
    wallet0(id),
  ]);
  return { citizen: c, wallet: wallet[0] ?? null, recentLedger: entries, skills, qualifications: quals, deployments, contracts, goals, memories: scope === "architect" ? memories : memories.filter((m) => m.visibility === "public"), latestObservation: obs[0] ?? null, proposals, roles: roles.map((r) => ({ ...r.r, institution: r.i })), relationships: rels };
}
async function wallet0(citizenId: string) {
  const [w] = await db.select().from(s.wallets).where(and(eq(s.wallets.ownerType, "citizen"), eq(s.wallets.ownerId, citizenId)));
  if (!w) return [];
  return db.select({ id: s.ledgerEntries.id, amountMinor: s.ledgerEntries.amountMinor, kind: s.ledgerTransactions.kind, memo: s.ledgerTransactions.memo, at: s.ledgerTransactions.simulatedAt })
    .from(s.ledgerEntries).innerJoin(s.ledgerTransactions, eq(s.ledgerTransactions.id, s.ledgerEntries.transactionId)).where(eq(s.ledgerEntries.walletId, w.id)).orderBy(desc(s.ledgerTransactions.createdAt)).limit(15);
}

export async function registry() {
  const orgs = await db.select().from(s.organizations).orderBy(asc(s.organizations.name));
  const providers = await db.select().from(s.inferenceProviders).orderBy(asc(s.inferenceProviders.name));
  const eps = await db.select({ ep: s.inferenceEndpoints, p: s.inferenceProviders.slug, v: s.modelVersions, f: s.modelFamilies.name, o: s.organizations.name })
    .from(s.inferenceEndpoints).innerJoin(s.inferenceProviders, eq(s.inferenceProviders.id, s.inferenceEndpoints.providerId)).innerJoin(s.modelVersions, eq(s.modelVersions.id, s.inferenceEndpoints.versionId))
    .innerJoin(s.modelFamilies, eq(s.modelFamilies.id, s.modelVersions.familyId)).innerJoin(s.organizations, eq(s.organizations.id, s.modelFamilies.organizationId));
  const checks = await db.select().from(s.registryChecks).orderBy(desc(s.registryChecks.verifiedAt));
  return {
    note: "Starting point only: not exhaustive, not a ranking, not verified. Refresh from trusted sources and verify manually.",
    organizations: orgs, providers: providers.map(({ apiKeyEnv, ...p }) => ({ ...p, keyConfigured: p.adapter === "mock" ? null : keyConfigured(apiKeyEnv) })),
    endpoints: eps.map((e) => ({ ...e.ep, provider: e.p, family: e.f, organization: e.o, version: e.v.version, eligibilityClass: e.v.eligibilityClass, versionLifecycle: e.v.lifecycle, openWeight: e.v.openWeight, latestCheck: checks.find((c) => c.endpointId === e.ep.id) ?? null })),
  };
}

export async function listEvents(worldId: string, scope: Scope, q: URLSearchParams, p: { offset: number; pageSize: number }) {
  const type = q.get("type"), actor = q.get("actorType"), from = Number(q.get("fromSeq") ?? 0) || 0;
  const where = and(eq(s.events.worldId, worldId), visFilter(scope), type ? sql`${s.events.type} like ${type.replace(/[%_]/g, "") + "%"}` : undefined, actor ? eq(s.events.actorType, actor) : undefined, from ? sql`${s.events.seq} >= ${from}` : undefined);
  const [{ c }] = await db.select({ c: count() }).from(s.events).where(where);
  const rows = await db.select().from(s.events).where(where).orderBy(desc(s.events.seq)).limit(p.pageSize).offset(p.offset);
  return { total: Number(c), rows };
}

export async function economy(worldId: string) {
  const wallets = await db.select().from(s.wallets).where(eq(s.wallets.worldId, worldId)).orderBy(asc(s.wallets.ownerType), asc(s.wallets.label));
  const txs = await db.select().from(s.ledgerTransactions).where(eq(s.ledgerTransactions.worldId, worldId)).orderBy(desc(s.ledgerTransactions.createdAt)).limit(30);
  const ents = txs.length ? await db.select({ e: s.ledgerEntries, label: s.wallets.label }).from(s.ledgerEntries).innerJoin(s.wallets, eq(s.wallets.id, s.ledgerEntries.walletId)).where(inArray(s.ledgerEntries.transactionId, txs.map((t) => t.id))) : [];
  const businesses = await db.select().from(s.businesses).where(eq(s.businesses.worldId, worldId));
  const prods = await db.select().from(s.products).where(eq(s.products.worldId, worldId));
  const inv = await db.select().from(s.inventory).where(eq(s.inventory.worldId, worldId));
  const purchases = await db.select().from(s.purchases).where(eq(s.purchases.worldId, worldId)).orderBy(desc(s.purchases.createdAt)).limit(20);
  const expenses = await db.select().from(s.businessExpenses).where(eq(s.businessExpenses.worldId, worldId)).orderBy(desc(s.businessExpenses.simulatedAt)).limit(20);
  return { reconciliation: await reconcileLedger(worldId), wallets, transactions: txs.map((t) => ({ ...t, entries: ents.filter((x) => x.e.transactionId === t.id).map((x) => ({ wallet: x.label, amountMinor: x.e.amountMinor })) })), businesses, products: prods, inventory: inv, purchases, expenses, market: await marketView(worldId) };
}

export async function work(worldId: string) {
  const [openings, applications, contracts, payroll, courses, enrollments, recipes, orders] = await Promise.all([
    db.select().from(s.jobOpenings).where(eq(s.jobOpenings.worldId, worldId)).orderBy(desc(s.jobOpenings.createdSimAt)),
    db.select().from(s.jobApplications).where(eq(s.jobApplications.worldId, worldId)).orderBy(desc(s.jobApplications.createdSimAt)).limit(50),
    db.select({ k: s.employmentContracts, name: s.citizens.name }).from(s.employmentContracts).innerJoin(s.citizens, eq(s.citizens.id, s.employmentContracts.citizenId)).where(eq(s.employmentContracts.worldId, worldId)).orderBy(desc(s.employmentContracts.startedAt)),
    db.select().from(s.payrollRuns).where(eq(s.payrollRuns.worldId, worldId)).orderBy(desc(s.payrollRuns.simulatedAt)).limit(30),
    db.select().from(s.courses).where(eq(s.courses.worldId, worldId)), db.select().from(s.enrollments).where(eq(s.enrollments.worldId, worldId)).orderBy(desc(s.enrollments.enrolledAt)).limit(30),
    db.select().from(s.productionRecipes).where(eq(s.productionRecipes.worldId, worldId)), db.select().from(s.productionOrders).where(eq(s.productionOrders.worldId, worldId)).orderBy(desc(s.productionOrders.startedAt)).limit(30),
  ]);
  return { openings, applications, contracts: contracts.map((c) => ({ ...c.k, citizenName: c.name })), payroll, courses, enrollments, recipes, orders };
}

export async function civic(worldId: string, scope: Scope) {
  const [institutions, roles, laws, versions, cases, adjs, appeals, elections, cands, challenges] = await Promise.all([
    db.select().from(s.institutions).where(eq(s.institutions.worldId, worldId)),
    db.select({ r: s.institutionRoles, name: s.citizens.name }).from(s.institutionRoles).innerJoin(s.citizens, eq(s.citizens.id, s.institutionRoles.citizenId)).where(eq(s.institutionRoles.worldId, worldId)).orderBy(desc(s.institutionRoles.startedAt)),
    db.select().from(s.laws).where(eq(s.laws.worldId, worldId)), db.select().from(s.lawVersions).where(eq(s.lawVersions.worldId, worldId)).orderBy(desc(s.lawVersions.version)),
    db.select().from(s.cases).where(and(eq(s.cases.worldId, worldId), scope === "architect" ? undefined : eq(s.cases.visibility, "public"))).orderBy(desc(s.cases.filedAt)),
    db.select().from(s.adjudications).where(eq(s.adjudications.worldId, worldId)), db.select().from(s.appeals).where(eq(s.appeals.worldId, worldId)),
    db.select().from(s.elections).where(eq(s.elections.worldId, worldId)).orderBy(desc(s.elections.createdSimAt)),
    db.select({ c: s.electionCandidates, name: s.citizens.name }).from(s.electionCandidates).innerJoin(s.citizens, eq(s.citizens.id, s.electionCandidates.citizenId)).where(eq(s.electionCandidates.worldId, worldId)),
    db.select().from(s.electionChallenges).where(eq(s.electionChallenges.worldId, worldId)),
  ]);
  return { institutions, roles: roles.map((r) => ({ ...r.r, citizenName: r.name })), laws: laws.map((l) => ({ ...l, versions: versions.filter((v) => v.lawId === l.id) })), cases: cases.map((c) => ({ ...c, adjudications: adjs.filter((a) => a.caseId === c.id), appeals: appeals.filter((a) => adjs.some((j) => j.id === a.adjudicationId && j.caseId === c.id)) })), elections: elections.map((e) => ({ ...e, candidates: cands.filter((c) => c.c.electionId === e.id).map((c) => ({ ...c.c, name: c.name })), challenges: challenges.filter((c) => c.electionId === e.id) })) };
}
export async function caseDetail(worldId: string, id: string, scope: Scope) {
  const [c] = await db.select().from(s.cases).where(and(eq(s.cases.id, id), eq(s.cases.worldId, worldId)));
  if (!c || (scope !== "architect" && c.visibility !== "public")) throw new AppError("CASE_NOT_FOUND", "Case not found", 404);
  const adjs = await db.select().from(s.adjudications).where(eq(s.adjudications.caseId, id));
  if (scope !== "architect") return { case: c, adjudications: adjs.map(({ rationale, ...a }) => ({ ...a, rationale })), restricted: "Evidence, statements and custody records require Architect authorization" };
  const [evidence, statements, hearings] = await Promise.all([db.select().from(s.evidenceItems).where(eq(s.evidenceItems.caseId, id)), db.select().from(s.caseStatements).where(eq(s.caseStatements.caseId, id)), db.select().from(s.hearings).where(eq(s.hearings.caseId, id))]);
  const custody = evidence.length ? await db.select().from(s.evidenceCustody).where(inArray(s.evidenceCustody.evidenceId, evidence.map((e) => e.id))).orderBy(asc(s.evidenceCustody.simulatedAt)) : [];
  return { case: c, adjudications: adjs, evidence, custody, statements, hearings };
}

export async function society(worldId: string, scope: Scope) {
  const [props, titles, rentals, households, members, rels, msgs] = await Promise.all([
    db.select().from(s.properties).where(eq(s.properties.worldId, worldId)), db.select({ t: s.propertyTitles, name: s.citizens.name }).from(s.propertyTitles).leftJoin(s.citizens, eq(s.citizens.id, s.propertyTitles.ownerId)).where(eq(s.propertyTitles.worldId, worldId)).orderBy(desc(s.propertyTitles.acquiredAt)),
    db.select().from(s.rentalContracts).where(eq(s.rentalContracts.worldId, worldId)), db.select().from(s.households).where(eq(s.households.worldId, worldId)), db.select().from(s.householdMembers).where(eq(s.householdMembers.worldId, worldId)),
    db.select().from(s.relationships).where(and(eq(s.relationships.worldId, worldId), scope === "architect" ? undefined : eq(s.relationships.visibility, "public"))),
    db.select().from(s.messages).where(and(eq(s.messages.worldId, worldId), scope === "architect" ? undefined : eq(s.messages.visibility, "public"))).orderBy(desc(s.messages.simulatedAt)).limit(40),
  ]);
  return { properties: props.map((p) => ({ ...p, title: titles.find((t) => t.t.propertyId === p.id && t.t.status === "active")?.t ?? null, owner: titles.find((t) => t.t.propertyId === p.id && t.t.status === "active")?.name ?? null, history: titles.filter((t) => t.t.propertyId === p.id).map((t) => ({ ...t.t, owner: t.name })) })), rentals, households: households.map((h) => ({ ...h, members: members.filter((m) => m.householdId === h.id && !m.leftAt) })), relationships: rels, messages: msgs };
}

export async function operations(worldId: string) {
  const [providers, usage, bud, ticks, sched, deployments] = await Promise.all([
    db.select().from(s.inferenceProviders), db.select().from(s.inferenceUsage).where(eq(s.inferenceUsage.worldId, worldId)).orderBy(desc(s.inferenceUsage.createdAt)).limit(30),
    db.select().from(s.budgetPolicies).where(eq(s.budgetPolicies.worldId, worldId)), db.select().from(s.tickRuns).where(eq(s.tickRuns.worldId, worldId)).orderBy(desc(s.tickRuns.tickNo)).limit(10),
    db.select().from(s.scheduledEvents).where(and(eq(s.scheduledEvents.worldId, worldId), eq(s.scheduledEvents.status, "pending"))).orderBy(asc(s.scheduledEvents.dueAt)).limit(20),
    db.select({ d: s.citizenDeployments, name: s.citizens.name }).from(s.citizenDeployments).innerJoin(s.citizens, eq(s.citizens.id, s.citizenDeployments.citizenId)).where(eq(s.citizenDeployments.worldId, worldId)).orderBy(desc(s.citizenDeployments.createdAt)).limit(40),
  ]);
  return { providers: providers.map(({ apiKeyEnv, ...p }) => ({ ...p, keyConfigured: p.adapter === "mock" ? null : keyConfigured(apiKeyEnv) })), usage, usageToday: await usageToday(worldId), budget: bud[0], ticks: ticks.map((t) => ({ ...t, steps: undefined, stepCount: (t.steps as unknown[]).length })), scheduled: sched, deployments: deployments.map((d) => ({ ...d.d, citizenName: d.name })), integrity: await verifyEvents(worldId) };
}

export async function proposals(worldId: string, status?: string) {
  return db.select({ p: s.actionProposals, name: s.citizens.name }).from(s.actionProposals).innerJoin(s.citizens, eq(s.citizens.id, s.actionProposals.citizenId)).where(and(eq(s.actionProposals.worldId, worldId), status ? eq(s.actionProposals.status, status) : undefined)).orderBy(desc(s.actionProposals.createdAt)).limit(50)
    .then((r) => r.map((x) => ({ ...x.p, citizenName: x.name })));
}
export async function stories(worldId: string) { return db.select().from(s.storyCandidates).where(eq(s.storyCandidates.worldId, worldId)).orderBy(desc(s.storyCandidates.createdAt)); }
export async function storyExport(worldId: string, p: { offset: number; pageSize: number }) {
  const rows = await db.select({ id: s.events.id, seq: s.events.seq, type: s.events.type, simulatedAt: s.events.simulatedAt, payload: s.events.payload, hash: s.events.hash }).from(s.events).where(and(eq(s.events.worldId, worldId), eq(s.events.visibility, "public"))).orderBy(asc(s.events.seq)).limit(p.pageSize).offset(p.offset);
  return { readOnly: true, publicEventsOnly: true, rows };
}
