// Deterministic seed. Everything created here is labelled "seed/simulation". Role/wealth assignment uses a seeded PRNG,
// never a model benchmark ranking. Registry rows are discovered/unverified/disabled.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { AppError, deleteWorldUnsafe, detId, emit, ensureGuards, mulberry32, runCtx, type Tx, type W } from "./core";
import { ORGS, PROVIDERS, DEMO_ENDPOINTS } from "./registry-data";
import { addProduct, createRecipe, ensureWallet, foundBusiness, mint, postLedger, treasuryWallet } from "./economy";
import { createCourse, postOpening } from "./employment";
import { enactLaw } from "./civic";
import { appointRole, createProperty } from "./society";
import { createDeployment } from "./gateway";
import { createGoal } from "./actions";
import { remember } from "./memory";

export const DEFAULT_SEED = 741103;
const NAMES = ["Amina Okafor", "Dario Vélez", "Lin Xiao", "Maren Holt", "Tomasz Kruk", "Priya Nair", "Jonas Bergström", "Sofia Marini", "Kofi Mensah", "Yuki Tanaka", "Elena Petrova", "Mateo Rojas"];
const SKILLS = ["baking", "repair", "teaching", "bookkeeping", "negotiation", "logistics"];

export async function seedRegistry(tx: Tx) {
  const org = new Map<string, string>();
  for (const [slug, name, kind] of ORGS) { const id = detId("registry", `org:${slug}`); await tx.insert(s.organizations).values({ id, slug, name, kind }).onConflictDoNothing(); org.set(slug, id); }
  for (const p of PROVIDERS) await tx.insert(s.inferenceProviders).values({ id: detId("registry", `prov:${p.slug}`), slug: p.slug, name: p.name, adapter: p.adapter, baseUrl: p.baseUrl, apiKeyEnv: p.keyEnv, isAggregator: !!p.aggregator, note: p.note, enabled: false }).onConflictDoNothing();
  for (const e of DEMO_ENDPOINTS) {
    const fam = detId("registry", `fam:${e.org}:${e.family}`), ver = detId("registry", `ver:${e.version}`);
    await tx.insert(s.modelFamilies).values({ id: fam, organizationId: org.get(e.org)!, slug: `${e.org}-${e.family}`.toLowerCase(), name: e.family }).onConflictDoNothing();
    await tx.insert(s.modelVersions).values({ id: ver, familyId: fam, slug: e.version, version: e.version, openWeight: e.openWeight, eligibilityClass: "C", lifecycle: "discovered", capabilities: { note: e.note } }).onConflictDoNothing();
    await tx.insert(s.inferenceEndpoints).values({ id: detId("registry", `ep:${e.key}`), providerId: detId("registry", `prov:${e.provider}`), versionId: ver, modelId: e.modelId, lifecycle: "discovered" }).onConflictDoNothing();
  }
}
export const endpointId = (key: string) => detId("registry", `ep:${key}`);

export async function seedWorld(o: { slug?: string; population?: number; seed?: number; reset?: boolean; name?: string } = {}) {
  const slug = o.slug ?? "ai-land", population = o.population ?? 12, seed = o.seed ?? DEFAULT_SEED;
  if (![3, 12].includes(population)) throw new AppError("INVALID_POPULATION", "population must be 3 or 12", 422);
  await ensureGuards();
  const [ex] = await db.select({ id: s.worlds.id }).from(s.worlds).where(eq(s.worlds.slug, slug));
  if (ex) { if (!o.reset) throw new AppError("WORLD_EXISTS", `World '${slug}' already exists`, 409); await deleteWorldUnsafe(slug); }
  const worldId = detId(`${seed}:${slug}`, "world");
  return runCtx({ actorType: "architect", actorId: "seed", source: "seed" }, () => db.transaction(async (tx) => {
    await seedRegistry(tx);
    const startAt = new Date("2040-01-02T08:00:00Z");
    await tx.insert(s.worlds).values({ id: worldId, slug, name: o.name ?? "AI Land (neutral demo world)", seed, simulatedAt: startAt, config: { minutesPerTick: 60, currency: "AIL", currencyMinorUnit: "cent", population, label: "Neutral demo world — seed/simulation data, not canon lore" } });
    await tx.insert(s.budgetPolicies).values({ worldId });
    const w: W = { id: worldId, slug, status: "running", simulatedAt: startAt, tickNo: 0, config: {}, inferenceEnabled: false, autonomyEnabled: false };
    const D = (k: string) => detId(worldId, k);
    const rng = mulberry32(seed);
    for (const [k, n, kind] of [["hall", "Town Hall", "civic"], ["market", "Market Square", "commerce"], ["homes", "Residential District", "residential"], ["workshops", "Harbor Workshops", "industry"], ["learning", "Learning Hall", "education"], ["court", "Courthouse", "civic"], ["police", "Police Station", "civic"]])
      await tx.insert(s.locations).values({ id: D(`loc:${k}`), worldId, key: k, name: n, kind });
    const genesis = await ensureWallet(tx, worldId, "system", "genesis", "Genesis issuance (counter-account)", true);
    const treasury = await treasuryWallet(tx, worldId);
    await emit(tx, w, { type: "world.created", payload: { slug, seed, population, dataLabel: "seed/simulation", genesisWalletId: genesis.id } });
    await mint(tx, w, treasury.id, 2_000_000, "Initial public treasury endowment (genesis)");

    // Institutions
    const INST: [string, string, string, string][] = [["city_hall", "City Hall", "executive", "Executive administration of the city"], ["council", "City Council", "council", "Legislation and budget oversight"], ["courthouse", "Courthouse", "judiciary", "Independent adjudication of cases and appeals"], ["police", "Police Department", "police", "Law enforcement and investigation"], ["election_commission", "Election Commission", "election_authority", "Administers elections"], ["learning_hall", "Learning Hall", "school", "Courses, assessments and qualifications"], ["records", "Public Records Office", "records", "Public records"]];
    const inst = new Map<string, string>();
    for (const [key, name, kind, mandate] of INST) {
      const id = D(`inst:${key}`); inst.set(key, id);
      const iw = await ensureWallet(tx, worldId, "institution", id, `${name} wallet`);
      await tx.insert(s.institutions).values({ id, worldId, key, name, kind, mandate, walletId: iw.id, authorityScopes: [kind] });
      if (["city_hall", "police", "courthouse", "learning_hall"].includes(key)) await postLedger(tx, w, { kind: "public_allocation", memo: `Budget allocation to ${name}`, entries: [{ walletId: treasury.id, amount: -150_000 }, { walletId: iw.id, amount: 150_000 }] });
    }

    // Citizens: shuffled by seeded PRNG → roles & wealth. No benchmark rank is used anywhere.
    const order = NAMES.slice(0, population).map((_, i) => i);
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const roleAt: Record<number, string> = population === 3
      ? { 0: "mayor", 1: "judge", 2: "baker_owner" }
      : { 0: "mayor", 1: "council_member", 2: "police_officer", 3: "police_officer", 4: "judge", 5: "judge", 6: "election_officer", 7: "school_director", 8: "baker_owner", 9: "workshop_owner", 10: "supply_owner", 11: "resident" };
    const cit: { id: string; name: string; role: string }[] = [];
    for (let slot = 0; slot < population; slot++) {
      const idx = order[slot]; const id = D(`citizen:${idx}`);
      await tx.insert(s.citizens).values({ id, worldId, key: `c${idx + 1}`, name: NAMES[idx], bio: "Seed citizen of the neutral demo world.", locationId: D("loc:homes"), activity: "idle" });
      const wal = await ensureWallet(tx, worldId, "citizen", id, `${NAMES[idx]} wallet`);
      await mint(tx, w, wal.id, 5000 + Math.floor(rng() * 3000) * 5, `Seed starting funds for ${NAMES[idx]} (seeded random)`);
      const picks = [...SKILLS].sort(() => rng() - 0.5).slice(0, 2);
      for (const sk of picks) await tx.insert(s.citizenSkills).values({ worldId, citizenId: id, skill: sk, level: 20 + Math.floor(rng() * 50), provenance: "seed" });
      cit.push({ id, name: NAMES[idx], role: roleAt[slot] });
    }
    const by = (role: string) => cit.filter((c) => c.role === role);
    const giveRole = async (instKey: string, role: string, who: { id: string }[]) => { for (const c of who) await appointRole(tx, w, { institutionId: inst.get(instKey)!, citizenId: c.id, role, source: "seed_rule", termDays: 365 }); };
    await giveRole("city_hall", "mayor", by("mayor")); await giveRole("council", "council_member", by("council_member"));
    await giveRole("police", "police_officer", by("police_officer")); await giveRole("courthouse", "judge", by("judge"));
    await giveRole("election_commission", "election_officer", by("election_officer")); await giveRole("learning_hall", "director", by("school_director"));

    // Laws
    await enactLaw(tx, w, { key: "fair_dealing", title: "Fair Dealing Act", text: "Citizens shall not deceive others in trade, nor misrepresent ownership or funds.", clauses: ["1. No fraudulent representation of funds or ownership.", "2. Complaints must cite verifiable events."], maxFineMinor: 2000, appealWindowDays: 3, defenseWindowDays: 2, jurisdictionInstitutionId: inst.get("courthouse") });
    await enactLaw(tx, w, { key: "public_order", title: "Public Order Act", text: "Citizens shall not disrupt public services or harass others.", clauses: ["1. No harassment.", "2. No obstruction of public services."], maxFineMinor: 1000, appealWindowDays: 3, defenseWindowDays: 2, jurisdictionInstitutionId: inst.get("courthouse") });

    // Businesses (initial stock is a declared initialization, logged in product.listed events)
    const supplyOwner = by("supply_owner")[0] ?? by("mayor")[0]; const bakerOwner = by("baker_owner")[0]; const workshopOwner = by("workshop_owner")[0];
    const supply = await foundBusiness(tx, w, { ownerCitizenId: supplyOwner.id, key: "millstone", name: "Millstone Supply", category: "raw_materials", startupCapitalMinor: 3000 });
    const flour = await addProduct(tx, w, { businessId: supply.businessId, sku: "FLOUR", name: "Flour (kg)", kind: "raw_material", priceMinor: 30, initialStock: 500 });
    const bakery = await foundBusiness(tx, w, { ownerCitizenId: bakerOwner.id, key: "daily-loaf", name: "Daily Loaf Bakery", category: "food", startupCapitalMinor: 4000 });
    const bread = await addProduct(tx, w, { businessId: bakery.businessId, sku: "BREAD", name: "Loaf of bread", kind: "good", priceMinor: 120, initialStock: 40 });
    await createRecipe(tx, w, { businessId: bakery.businessId, name: "Bake bread", outputProductId: bread.productId, outputQty: 5, inputs: [{ productId: flour.productId, qty: 2 }], laborMinutes: 120, requiredSkill: "baking", minSkillLevel: 0, capacityPerOrder: 10 });
    await postOpening(tx, w, { employerType: "business", employerId: bakery.businessId, title: "Baker's assistant", requiredSkill: "baking", minSkillLevel: 15, salaryMinor: 1500, payFrequencyDays: 7 });
    if (population === 12 && workshopOwner) {
      const ws = await foundBusiness(tx, w, { ownerCitizenId: workshopOwner.id, key: "harbor-repairs", name: "Harbor Repairs", category: "services", startupCapitalMinor: 3000 });
      await addProduct(tx, w, { businessId: ws.businessId, sku: "REPAIR", name: "Repair service", kind: "service", priceMinor: 500 });
      await postOpening(tx, w, { employerType: "business", employerId: ws.businessId, title: "Repair technician", requiredSkill: "repair", minSkillLevel: 25, salaryMinor: 1800, payFrequencyDays: 7 });
      await postOpening(tx, w, { employerType: "institution", employerId: inst.get("learning_hall")!, title: "Tutor", requiredSkill: "teaching", minSkillLevel: 30, requiredQualification: "baking_certificate", salaryMinor: 1600, payFrequencyDays: 7 });
    }
    await createCourse(tx, w, { institutionId: inst.get("learning_hall")!, code: "BAKE101", title: "Baking Basics", skill: "baking", levelGrant: 15, requiredHours: 6, feeMinor: 500, qualificationCode: "baking_certificate" });
    await createCourse(tx, w, { institutionId: inst.get("learning_hall")!, code: "BOOK101", title: "Bookkeeping Fundamentals", skill: "bookkeeping", levelGrant: 10, requiredHours: 8, feeMinor: 400, qualificationCode: "bookkeeping_certificate" });

    // Property: initial allocation is a documented seed rule.
    const homes = Math.min(population, 6);
    for (let i = 0; i < homes; i++) await createProperty(tx, w, { name: `House ${i + 1}`, kind: "residential", ownerCitizenId: cit[Math.floor(rng() * cit.length)].id, locationId: D("loc:homes") });
    await createProperty(tx, w, { name: "Market Stall 1", kind: "commercial" });

    // Deployments: documented candidates cycling over the first three endpoints. All remain disabled/unverified.
    const cand = ["cand-llama-or", "cand-gemini-lite", "cand-gemini-flash"];
    for (let i = 0; i < cit.length; i++) await createDeployment(tx, w, { citizenId: cit[i].id, endpointId: endpointId(cand[i % 3]), reason: "Seed assignment (reproducible random cycle; not benchmark-ranked). Endpoint unverified & disabled." });
    for (const c of cit) {
      await createGoal(tx, w, { citizenId: c.id, title: "Establish a stable income", kind: "economic", priority: 3, source: "seed" });
      await remember(tx, w, c.id, { kind: "semantic", source: "operator", content: `You are ${c.name}, a citizen of a neutral demo world. This identity is seed data.`, importance: 2 });
    }
    await tx.insert(s.scheduledEvents).values({ worldId, dueAt: new Date(startAt.getTime() + 864e5), kind: "world.announcement", payload: { text: "Founding day of the demo world." }, dedupeKey: "seed:founding-day" });
    await emit(tx, w, { type: "seed.completed", payload: { population, seed, roles: cit.map((c) => ({ citizenId: c.id, role: c.role })), method: "seeded PRNG shuffle; no benchmark ranking used" } });
    return { worldId, slug, population, seed, citizens: cit };
  }));
}
