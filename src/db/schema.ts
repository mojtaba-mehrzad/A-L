// AI Land canonical schema (v0.2). One database, one transaction authority.
// Registry tables are global; everything else is world-scoped (ON DELETE CASCADE from worlds).
import { sql } from "drizzle-orm";
import {
  bigint, boolean, check, index, integer, jsonb, pgTable, text, timestamp, unique, uniqueIndex, uuid,
} from "drizzle-orm/pg-core";

const ts = (n: string) => timestamp(n, { withTimezone: true, mode: "date" });
const money = (n: string) => bigint(n, { mode: "number" });
const pk = () => uuid("id").primaryKey().defaultRandom();
const created = () => ts("created_at").notNull().defaultNow();
const wid = () => uuid("world_id").notNull().references(() => worlds.id, { onDelete: "cascade" });
const uuidArr = (n: string) => uuid(n).array().notNull().default(sql`'{}'::uuid[]`);
const json = (n: string) => jsonb(n).notNull().default(sql`'{}'::jsonb`);

// ───────────────────────── World core ─────────────────────────
export const worlds = pgTable("worlds", {
  id: pk(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  seed: integer("seed").notNull(),
  dataLabel: text("data_label").notNull().default("seed/simulation"),
  status: text("status").notNull().default("running"), // running | paused
  simulatedAt: ts("simulated_at").notNull(),
  tickNo: integer("tick_no").notNull().default(0),
  config: json("config"),
  inferenceEnabled: boolean("inference_enabled").notNull().default(false),
  autonomyEnabled: boolean("autonomy_enabled").notNull().default(false),
  eventSeq: integer("event_seq").notNull().default(0),
  headHash: text("head_hash").notNull().default("GENESIS"),
  createdAt: created(),
}, (t) => [check("worlds_status_chk", sql`${t.status} in ('running','paused')`)]);

export const locations = pgTable("locations", {
  id: pk(), worldId: wid(), key: text("key").notNull(), name: text("name").notNull(),
  kind: text("kind").notNull(), description: text("description").notNull().default(""),
}, (t) => [unique("locations_world_key").on(t.worldId, t.key)]);

export const events = pgTable("events", {
  id: pk(), worldId: wid(),
  seq: integer("seq").notNull(),
  type: text("type").notNull(),
  schemaVersion: integer("schema_version").notNull().default(1),
  simulatedAt: ts("simulated_at").notNull(),
  recordedAt: ts("recorded_at").notNull().defaultNow(),
  actorType: text("actor_type").notNull(), // citizen | architect | system | institution
  actorId: text("actor_id"),
  source: text("source").notNull(),
  correlationId: text("correlation_id").notNull(),
  causationEventId: uuid("causation_event_id"),
  visibility: text("visibility").notNull().default("public"), // public | restricted | private
  payload: json("payload"),
  prevHash: text("prev_hash").notNull(),
  hash: text("hash").notNull(),
}, (t) => [
  unique("events_world_seq").on(t.worldId, t.seq),
  index("events_world_type_idx").on(t.worldId, t.type),
  index("events_world_vis_idx").on(t.worldId, t.visibility, t.seq),
  check("events_vis_chk", sql`${t.visibility} in ('public','restricted','private')`),
]);

export const idempotencyKeys = pgTable("idempotency_keys", {
  id: pk(), worldId: wid(), key: text("key").notNull(), scope: text("scope").notNull(),
  fingerprint: text("fingerprint").notNull(), response: jsonb("response"), createdAt: created(),
}, (t) => [unique("idem_world_key").on(t.worldId, t.key)]);

export const tickRuns = pgTable("tick_runs", {
  id: pk(), worldId: wid(), tickNo: integer("tick_no").notNull(),
  fromSimulatedAt: ts("from_simulated_at").notNull(), toSimulatedAt: ts("to_simulated_at").notNull(),
  status: text("status").notNull().default("completed"),
  steps: jsonb("steps").notNull().default(sql`'[]'::jsonb`),
  summary: json("summary"), startedAt: created(), finishedAt: ts("finished_at"),
}, (t) => [unique("tick_world_no").on(t.worldId, t.tickNo)]);

export const scheduledEvents = pgTable("scheduled_events", {
  id: pk(), worldId: wid(), dueAt: ts("due_at").notNull(), kind: text("kind").notNull(),
  payload: json("payload"), dedupeKey: text("dedupe_key").notNull(),
  status: text("status").notNull().default("pending"), // pending | done | failed | cancelled
  processedTick: integer("processed_tick"), error: text("error"), createdAt: created(),
}, (t) => [
  unique("sched_world_dedupe").on(t.worldId, t.dedupeKey),
  index("sched_due_idx").on(t.worldId, t.status, t.dueAt),
]);

// ───────────────────────── Dynamic Model Registry ─────────────────────────
export const organizations = pgTable("organizations", {
  id: pk(), slug: text("slug").notNull().unique(), name: text("name").notNull(),
  kind: text("kind").notNull().default("company"), // company | lab | university | independent | community
  lifecycle: text("lifecycle").notNull().default("discovered"),
  sourceUrl: text("source_url"), note: text("note"), createdAt: created(),
});
export const modelFamilies = pgTable("model_families", {
  id: pk(), organizationId: uuid("organization_id").notNull().references(() => organizations.id),
  slug: text("slug").notNull().unique(), name: text("name").notNull(),
  modality: text("modality").notNull().default("language"), createdAt: created(),
});
export const modelVersions = pgTable("model_versions", {
  id: pk(), familyId: uuid("family_id").notNull().references(() => modelFamilies.id),
  slug: text("slug").notNull().unique(), version: text("version").notNull(),
  artifactHash: text("artifact_hash"), modality: text("modality").notNull().default("language"),
  openWeight: boolean("open_weight").notNull().default(false),
  eligibilityClass: text("eligibility_class").notNull().default("C"), // A | B | C | D
  lifecycle: text("lifecycle").notNull().default("discovered"),
  capabilities: json("capabilities"), createdAt: created(),
}, (t) => [check("mv_class_chk", sql`${t.eligibilityClass} in ('A','B','C','D')`)]);
export const inferenceProviders = pgTable("inference_providers", {
  id: pk(), slug: text("slug").notNull().unique(), name: text("name").notNull(),
  adapter: text("adapter").notNull(), // openai_compatible | gemini | cohere | cloudflare | mock
  baseUrl: text("base_url").notNull(), apiKeyEnv: text("api_key_env"),
  enabled: boolean("enabled").notNull().default(false),
  isAggregator: boolean("is_aggregator").notNull().default(false),
  note: text("note"), createdAt: created(),
});
export const inferenceEndpoints = pgTable("inference_endpoints", {
  id: pk(), providerId: uuid("provider_id").notNull().references(() => inferenceProviders.id),
  versionId: uuid("version_id").notNull().references(() => modelVersions.id),
  modelId: text("model_id").notNull(), route: text("route").notNull().default("chat"),
  enabled: boolean("enabled").notNull().default(false),
  allowlisted: boolean("allowlisted").notNull().default(false),
  lifecycle: text("lifecycle").notNull().default("discovered"),
  offerType: text("offer_type").notNull().default("unknown"), // permanent_free|trial|temporary_promotion|paid|unknown
  priceInputMicrosPerMTok: bigint("price_in_micros_per_mtok", { mode: "number" }),
  priceOutputMicrosPerMTok: bigint("price_out_micros_per_mtok", { mode: "number" }),
  quotaRequestsPerDay: integer("quota_requests_per_day"),
  quotaTokensPerDay: integer("quota_tokens_per_day"),
  createdAt: created(),
}, (t) => [unique("ep_provider_model_route").on(t.providerId, t.modelId, t.route)]);
export const registryChecks = pgTable("registry_checks", {
  id: pk(), endpointId: uuid("endpoint_id").notNull().references(() => inferenceEndpoints.id),
  sourceUrl: text("source_url").notNull(), sourceTimestamp: ts("source_timestamp").notNull(),
  verifiedAt: ts("verified_at").notNull(), expiresAt: ts("expires_at"),
  offerType: text("offer_type").notNull(), priceNote: text("price_note"),
  quotaNote: text("quota_note"), regionEligibility: text("region_eligibility"),
  cardRequired: boolean("card_required"), retentionTerms: text("retention_terms"),
  verifiedBy: text("verified_by").notNull(), note: text("note"),
  accessConfirmed: boolean("access_confirmed").notNull().default(false), // pricing page != live access
  createdAt: created(),
});
export const providerHealthChecks = pgTable("provider_health_checks", {
  id: pk(), providerId: uuid("provider_id").notNull().references(() => inferenceProviders.id),
  kind: text("kind").notNull().default("configuration"), ok: boolean("ok").notNull(),
  detail: json("detail"), createdAt: created(),
});
export const budgetPolicies = pgTable("budget_policies", {
  id: pk(), worldId: wid().unique(),
  paidEnabled: boolean("paid_enabled").notNull().default(false),
  dailyCostCapMicros: bigint("daily_cost_cap_micros", { mode: "number" }).notNull().default(0),
  maxCallsPerTick: integer("max_calls_per_tick").notNull().default(3),
  maxCallsPerDay: integer("max_calls_per_day").notNull().default(50),
  maxActionsPerTick: integer("max_actions_per_tick").notNull().default(20),
  maxCitizensPerTick: integer("max_citizens_per_tick").notNull().default(50),
  maxActionsPerCitizenPerTick: integer("max_actions_per_citizen_per_tick").notNull().default(2),
  tickTimeBudgetMs: integer("tick_time_budget_ms").notNull().default(5000),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [check("budget_cap_nonneg", sql`${t.dailyCostCapMicros} >= 0`)]);

// ───────────────────────── Citizens ─────────────────────────
export const citizens = pgTable("citizens", {
  id: pk(), worldId: wid(), key: text("key").notNull(), name: text("name").notNull(),
  bio: text("bio").notNull().default(""),
  status: text("status").notNull().default("active"), // active | suspended | inactive
  autonomyMode: text("autonomy_mode").notNull().default("manual"), // manual | operator_approved | limited_autonomous
  enabled: boolean("enabled").notNull().default(true),
  activity: text("activity").notNull().default("idle"), activitySince: ts("activity_since"),
  locationId: uuid("location_id").references(() => locations.id),
  reputation: integer("reputation").notNull().default(0),
  lastObservedTick: integer("last_observed_tick").notNull().default(-1),
  dataLabel: text("data_label").notNull().default("seed/simulation"), createdAt: created(),
}, (t) => [unique("citizens_world_key").on(t.worldId, t.key)]);
export const citizenSkills = pgTable("citizen_skills", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  skill: text("skill").notNull(), level: integer("level").notNull().default(0),
  provenance: text("provenance").notNull().default("seed"), // seed | course | work | assessment
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [unique("skill_unique").on(t.citizenId, t.skill), check("skill_level", sql`${t.level} between 0 and 100`)]);
export const qualifications = pgTable("qualifications", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  code: text("code").notNull(), issuerInstitutionId: uuid("issuer_institution_id").notNull(),
  basis: text("basis").notNull(), basisRef: uuid("basis_ref"), // enrollment id
  issuedAt: ts("issued_at").notNull(), revoked: boolean("revoked").notNull().default(false),
}, (t) => [unique("qual_unique").on(t.citizenId, t.code)]);
export const citizenDeployments = pgTable("citizen_deployments", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  endpointId: uuid("endpoint_id").notNull().references(() => inferenceEndpoints.id),
  status: text("status").notNull().default("active"), // active | paused | ended
  identity: json("identity"), // immutable identity snapshot at deployment time
  previousDeploymentId: uuid("previous_deployment_id"), reason: text("reason").notNull(),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  pausedReason: text("paused_reason"), startedAt: ts("started_at").notNull(), endedAt: ts("ended_at"),
  createdAt: created(),
}, (t) => [uniqueIndex("one_live_deployment").on(t.citizenId).where(sql`${t.status} <> 'ended'`)]);
export const inferenceUsage = pgTable("inference_usage", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id"), deploymentId: uuid("deployment_id"),
  identity: json("identity"), outcome: text("outcome").notNull(), // ok | error | blocked
  blockReasons: jsonb("block_reasons"), errorClass: text("error_class"),
  inputTokens: integer("input_tokens").notNull().default(0), outputTokens: integer("output_tokens").notNull().default(0),
  costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
  latencyMs: integer("latency_ms"), correlationId: text("correlation_id"), createdAt: created(),
}, (t) => [index("usage_world_day").on(t.worldId, t.createdAt)]);
export const citizenObservations = pgTable("citizen_observations", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  tickNo: integer("tick_no").notNull(), simulatedAt: ts("simulated_at").notNull(),
  content: json("content"), createdAt: created(),
}, (t) => [index("obs_citizen_idx").on(t.citizenId, t.tickNo)]);
export const citizenMemories = pgTable("citizen_memories", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  kind: text("kind").notNull(), // working | episodic_short | episodic_long | semantic | relationship | commitment
  content: text("content").notNull(),
  source: text("source").notNull(), // canonical_event | observation | model_claim | consolidation | operator
  eventIds: uuidArr("event_ids"), visibility: text("visibility").notNull().default("private"),
  confidence: integer("confidence").notNull().default(100), importance: integer("importance").notNull().default(1),
  status: text("status").notNull().default("active"), // active | consolidated | obsolete
  supersededBy: uuid("superseded_by"), revisions: jsonb("revisions").notNull().default(sql`'[]'::jsonb`),
  createdSimAt: ts("created_sim_at").notNull(), relevantSimAt: ts("relevant_sim_at"), createdAt: created(),
}, (t) => [index("mem_citizen_idx").on(t.citizenId, t.status, t.kind),
  check("mem_conf", sql`${t.confidence} between 0 and 100`)]);
export const citizenGoals = pgTable("citizen_goals", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  title: text("title").notNull(), kind: text("kind").notNull().default("general"),
  status: text("status").notNull().default("active"), // proposed|active|blocked|completed|abandoned
  priority: integer("priority").notNull().default(3), progress: integer("progress").notNull().default(0),
  dependsOn: uuidArr("depends_on"), deadlineAt: ts("deadline_at"),
  completionEvidence: jsonb("completion_evidence"), revisions: jsonb("revisions").notNull().default(sql`'[]'::jsonb`),
  createdSimAt: ts("created_sim_at").notNull(), createdAt: created(),
}, (t) => [check("goal_prog", sql`${t.progress} between 0 and 100`), check("goal_prio", sql`${t.priority} between 1 and 5`)]);
export const actionProposals = pgTable("action_proposals", {
  id: pk(), worldId: wid(), citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  deploymentId: uuid("deployment_id"), source: text("source").notNull(), // operator_manual | model_gateway | scripted_test
  rawOutput: text("raw_output").notNull(), parsed: jsonb("parsed"), actionType: text("action_type"),
  status: text("status").notNull().default("pending_review"),
  // pending_review | rejected_schema | approved | rejected | executed | failed
  schemaError: text("schema_error"), correlationId: text("correlation_id"), createdAt: created(),
}, (t) => [index("prop_status_idx").on(t.worldId, t.status)]);
export const actionDecisions = pgTable("action_decisions", {
  id: pk(), worldId: wid(), proposalId: uuid("proposal_id").notNull().references(() => actionProposals.id),
  decision: text("decision").notNull(), decidedBy: text("decided_by").notNull(), reason: text("reason"),
  feedback: text("feedback"), resultEventId: uuid("result_event_id"), createdAt: created(),
});

// ───────────────────────── Money & economy ─────────────────────────
export const wallets = pgTable("wallets", {
  id: pk(), worldId: wid(), ownerType: text("owner_type").notNull(), ownerId: text("owner_id").notNull(),
  label: text("label").notNull(), balanceMinor: money("balance_minor").notNull().default(0),
  allowNegative: boolean("allow_negative").notNull().default(false), frozen: boolean("frozen").notNull().default(false),
  createdAt: created(),
}, (t) => [unique("wallet_owner").on(t.worldId, t.ownerType, t.ownerId),
  check("wallet_nonneg", sql`${t.balanceMinor} >= 0 or ${t.allowNegative}`)]);
export const ledgerTransactions = pgTable("ledger_transactions", {
  id: pk(), worldId: wid(), kind: text("kind").notNull(), memo: text("memo").notNull().default(""),
  simulatedAt: ts("simulated_at").notNull(), correlationId: text("correlation_id"), createdAt: created(),
});
export const ledgerEntries = pgTable("ledger_entries", {
  id: pk(), worldId: wid(), transactionId: uuid("transaction_id").notNull().references(() => ledgerTransactions.id),
  walletId: uuid("wallet_id").notNull().references(() => wallets.id), amountMinor: money("amount_minor").notNull(),
}, (t) => [index("entries_tx_idx").on(t.transactionId), index("entries_wallet_idx").on(t.walletId),
  check("entry_nonzero", sql`${t.amountMinor} <> 0`)]);
export const businesses = pgTable("businesses", {
  id: pk(), worldId: wid(), key: text("key").notNull(), name: text("name").notNull(), category: text("category").notNull(),
  status: text("status").notNull().default("active"), // founding | active | insolvent | closed
  ownerCitizenId: uuid("owner_citizen_id").notNull().references(() => citizens.id),
  walletId: uuid("wallet_id"), premisesPropertyId: uuid("premises_property_id"),
  closedReason: text("closed_reason"), foundedAt: ts("founded_at").notNull(), createdAt: created(),
}, (t) => [unique("biz_world_key").on(t.worldId, t.key)]);
export const products = pgTable("products", {
  id: pk(), worldId: wid(), businessId: uuid("business_id").notNull().references(() => businesses.id),
  sku: text("sku").notNull(), name: text("name").notNull(), kind: text("kind").notNull().default("good"), // good|raw_material|service
  priceMinor: money("price_minor").notNull(), active: boolean("active").notNull().default(true),
}, (t) => [unique("product_sku").on(t.worldId, t.sku), check("price_pos", sql`${t.priceMinor} > 0`)]);
export const inventory = pgTable("inventory", {
  id: pk(), worldId: wid(), ownerType: text("owner_type").notNull(), ownerId: uuid("owner_id").notNull(),
  productId: uuid("product_id").notNull().references(() => products.id), quantity: integer("quantity").notNull().default(0),
}, (t) => [unique("inv_unique").on(t.ownerType, t.ownerId, t.productId), check("inv_nonneg", sql`${t.quantity} >= 0`)]);
export const purchases = pgTable("purchases", {
  id: pk(), worldId: wid(), buyerType: text("buyer_type").notNull(), buyerId: uuid("buyer_id").notNull(),
  productId: uuid("product_id").notNull().references(() => products.id), sellerBusinessId: uuid("seller_business_id").notNull(),
  quantity: integer("quantity").notNull(), unitPriceMinor: money("unit_price_minor").notNull(),
  totalMinor: money("total_minor").notNull(), transactionId: uuid("transaction_id").notNull(),
  simulatedAt: ts("simulated_at").notNull(), createdAt: created(),
}, (t) => [index("purch_world_idx").on(t.worldId, t.productId, t.simulatedAt), check("purch_qty", sql`${t.quantity} > 0`)]);
export const productionRecipes = pgTable("production_recipes", {
  id: pk(), worldId: wid(), businessId: uuid("business_id").notNull().references(() => businesses.id),
  name: text("name").notNull(), outputProductId: uuid("output_product_id").notNull().references(() => products.id),
  outputQty: integer("output_qty").notNull(), inputs: jsonb("inputs").notNull().default(sql`'[]'::jsonb`), // [{productId, qty}]
  laborMinutes: integer("labor_minutes").notNull().default(60), requiredSkill: text("required_skill"),
  minSkillLevel: integer("min_skill_level").notNull().default(0),
  capacityPerOrder: integer("capacity_per_order").notNull().default(10),
}, (t) => [check("recipe_out", sql`${t.outputQty} > 0`)]);
export const productionOrders = pgTable("production_orders", {
  id: pk(), worldId: wid(), businessId: uuid("business_id").notNull().references(() => businesses.id),
  recipeId: uuid("recipe_id").notNull().references(() => productionRecipes.id),
  runs: integer("runs").notNull(), workerCitizenId: uuid("worker_citizen_id"),
  status: text("status").notNull().default("in_progress"), // in_progress | completed | cancelled
  inputsConsumed: jsonb("inputs_consumed").notNull().default(sql`'[]'::jsonb`),
  startedAt: ts("started_at").notNull(), dueAt: ts("due_at").notNull(), completedAt: ts("completed_at"),
}, (t) => [index("prod_biz_idx").on(t.businessId, t.status), check("prod_runs", sql`${t.runs} > 0`)]);
export const businessExpenses = pgTable("business_expenses", {
  id: pk(), worldId: wid(), businessId: uuid("business_id").notNull().references(() => businesses.id),
  category: text("category").notNull(), amountMinor: money("amount_minor").notNull(),
  transactionId: uuid("transaction_id").notNull(), simulatedAt: ts("simulated_at").notNull(),
}, (t) => [check("exp_pos", sql`${t.amountMinor} > 0`)]);

// ───────────────────────── Institutions & employment ─────────────────────────
export const institutions = pgTable("institutions", {
  id: pk(), worldId: wid(), key: text("key").notNull(), name: text("name").notNull(),
  kind: text("kind").notNull(), // executive|council|judiciary|police|election_authority|audit|school|records|civic_org
  mandate: text("mandate").notNull(), jurisdiction: text("jurisdiction").notNull().default("city"),
  authorityScopes: jsonb("authority_scopes").notNull().default(sql`'[]'::jsonb`),
  walletId: uuid("wallet_id"), status: text("status").notNull().default("active"), createdAt: created(),
}, (t) => [unique("inst_world_key").on(t.worldId, t.key)]);
export const institutionRoles = pgTable("institution_roles", {
  id: pk(), worldId: wid(), institutionId: uuid("institution_id").notNull().references(() => institutions.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), role: text("role").notNull(),
  status: text("status").notNull().default("active"), // active | ended
  source: text("source").notNull(), // seed_rule | appointment | election
  electionId: uuid("election_id"), startedAt: ts("started_at").notNull(), termEndsAt: ts("term_ends_at"),
  endedAt: ts("ended_at"), endReason: text("end_reason"),
}, (t) => [index("roles_inst_idx").on(t.institutionId, t.role, t.status)]);
export const jobOpenings = pgTable("job_openings", {
  id: pk(), worldId: wid(), employerType: text("employer_type").notNull(), employerId: uuid("employer_id").notNull(),
  title: text("title").notNull(), requiredSkill: text("required_skill"), minSkillLevel: integer("min_skill_level").notNull().default(0),
  requiredQualification: text("required_qualification"), salaryMinor: money("salary_minor").notNull(),
  payFrequencyDays: integer("pay_frequency_days").notNull().default(7), scheduleNote: text("schedule_note").notNull().default("Mon-Fri 09:00-17:00"),
  slots: integer("slots").notNull().default(1), status: text("status").notNull().default("open"), // open | filled | closed
  createdSimAt: ts("created_sim_at").notNull(),
}, (t) => [check("job_salary", sql`${t.salaryMinor} > 0`), check("job_freq", sql`${t.payFrequencyDays} > 0`)]);
export const jobApplications = pgTable("job_applications", {
  id: pk(), worldId: wid(), openingId: uuid("opening_id").notNull().references(() => jobOpenings.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  status: text("status").notNull().default("submitted"), // submitted | assessed | hired | rejected | withdrawn
  assessmentScore: integer("assessment_score"), assessmentNote: text("assessment_note"),
  decidedBy: uuid("decided_by"), decisionReason: text("decision_reason"), createdSimAt: ts("created_sim_at").notNull(),
}, (t) => [unique("app_unique").on(t.openingId, t.citizenId)]);
export const employmentContracts = pgTable("employment_contracts", {
  id: pk(), worldId: wid(), employerType: text("employer_type").notNull(), employerId: uuid("employer_id").notNull(),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), openingId: uuid("opening_id"),
  title: text("title").notNull(), salaryMinor: money("salary_minor").notNull(), payFrequencyDays: integer("pay_frequency_days").notNull(),
  status: text("status").notNull().default("active"), // active | on_leave | resigned | terminated
  startedAt: ts("started_at").notNull(), endedAt: ts("ended_at"), endReason: text("end_reason"),
  nextPayAt: ts("next_pay_at").notNull(),
}, (t) => [index("emp_pay_idx").on(t.worldId, t.status, t.nextPayAt),
  uniqueIndex("emp_one_active_per_opening").on(t.openingId, t.citizenId).where(sql`${t.status} in ('active','on_leave')`)]);
export const payrollRuns = pgTable("payroll_runs", {
  id: pk(), worldId: wid(), contractId: uuid("contract_id").notNull().references(() => employmentContracts.id),
  periodEnd: ts("period_end").notNull(), amountMinor: money("amount_minor").notNull(),
  status: text("status").notNull(), // paid | arrears
  transactionId: uuid("transaction_id"), note: text("note"), simulatedAt: ts("simulated_at").notNull(),
}, (t) => [uniqueIndex("payroll_paid_once").on(t.contractId, t.periodEnd).where(sql`${t.status} = 'paid'`)]);
export const courses = pgTable("courses", {
  id: pk(), worldId: wid(), institutionId: uuid("institution_id").notNull().references(() => institutions.id),
  code: text("code").notNull(), title: text("title").notNull(), skill: text("skill").notNull(),
  levelGrant: integer("level_grant").notNull().default(10), requiredHours: integer("required_hours").notNull().default(8),
  feeMinor: money("fee_minor").notNull().default(0), passScore: integer("pass_score").notNull().default(60),
  qualificationCode: text("qualification_code"),
}, (t) => [unique("course_code").on(t.worldId, t.code)]);
export const enrollments = pgTable("enrollments", {
  id: pk(), worldId: wid(), courseId: uuid("course_id").notNull().references(() => courses.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id),
  status: text("status").notNull().default("enrolled"), // enrolled | passed | failed | withdrawn
  studyHours: integer("study_hours").notNull().default(0), score: integer("score"),
  enrolledAt: ts("enrolled_at").notNull(), assessedAt: ts("assessed_at"),
}, (t) => [uniqueIndex("enroll_one_open").on(t.courseId, t.citizenId).where(sql`${t.status} = 'enrolled'`)]);

// ───────────────────────── Law & justice ─────────────────────────
export const laws = pgTable("laws", {
  id: pk(), worldId: wid(), key: text("key").notNull(), title: text("title").notNull(),
  jurisdictionInstitutionId: uuid("jurisdiction_institution_id"), status: text("status").notNull().default("active"),
}, (t) => [unique("law_world_key").on(t.worldId, t.key)]);
export const lawVersions = pgTable("law_versions", {
  id: pk(), worldId: wid(), lawId: uuid("law_id").notNull().references(() => laws.id), version: integer("version").notNull(),
  text: text("text").notNull(), clauses: jsonb("clauses").notNull().default(sql`'[]'::jsonb`),
  maxFineMinor: money("max_fine_minor").notNull().default(0), appealWindowDays: integer("appeal_window_days").notNull().default(3),
  defenseWindowDays: integer("defense_window_days").notNull().default(2),
  status: text("status").notNull().default("active"), // active | superseded
  effectiveAt: ts("effective_at").notNull(),
}, (t) => [unique("lawv_unique").on(t.lawId, t.version), uniqueIndex("lawv_one_active").on(t.lawId).where(sql`${t.status} = 'active'`)]);
export const cases = pgTable("cases", {
  id: pk(), worldId: wid(), caseNo: text("case_no").notNull(), lawVersionId: uuid("law_version_id").notNull().references(() => lawVersions.id),
  complainantId: uuid("complainant_id").notNull().references(() => citizens.id),
  respondentId: uuid("respondent_id").references(() => citizens.id),
  summary: text("summary").notNull(),
  status: text("status").notNull().default("filed"),
  // filed | investigating | defense_open | hearing | adjudicated | appealed | closed
  investigatorId: uuid("investigator_id"), adjudicatorId: uuid("adjudicator_id"),
  notifiedAt: ts("notified_at"), defenseDueAt: ts("defense_due_at"), visibility: text("visibility").notNull().default("public"),
  filedAt: ts("filed_at").notNull(), closedAt: ts("closed_at"),
}, (t) => [unique("case_no_unique").on(t.worldId, t.caseNo)]);
export const evidenceItems = pgTable("evidence_items", {
  id: pk(), worldId: wid(), caseId: uuid("case_id").notNull().references(() => cases.id),
  kind: text("kind").notNull(), // canonical_event | witness_statement | document
  eventId: uuid("event_id").references(() => events.id), statementId: uuid("statement_id"),
  description: text("description").notNull(), provenance: text("provenance").notNull(),
  submittedBy: uuid("submitted_by").notNull(), visibility: text("visibility").notNull().default("restricted"),
  createdSimAt: ts("created_sim_at").notNull(),
});
export const evidenceCustody = pgTable("evidence_custody", {
  id: pk(), worldId: wid(), evidenceId: uuid("evidence_id").notNull().references(() => evidenceItems.id),
  action: text("action").notNull(), actorId: uuid("actor_id").notNull(), note: text("note"), simulatedAt: ts("simulated_at").notNull(),
});
export const caseStatements = pgTable("case_statements", {
  id: pk(), worldId: wid(), caseId: uuid("case_id").notNull().references(() => cases.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), kind: text("kind").notNull(), // witness | defense
  content: text("content").notNull(), createdSimAt: ts("created_sim_at").notNull(),
});
export const hearings = pgTable("hearings", {
  id: pk(), worldId: wid(), caseId: uuid("case_id").notNull().references(() => cases.id),
  adjudicatorId: uuid("adjudicator_id").notNull().references(() => citizens.id), heldAt: ts("held_at").notNull(), record: text("record").notNull(),
});
export const adjudications = pgTable("adjudications", {
  id: pk(), worldId: wid(), caseId: uuid("case_id").notNull().references(() => cases.id),
  adjudicatorId: uuid("adjudicator_id").notNull().references(() => citizens.id),
  outcome: text("outcome").notNull(), // upheld | dismissed | inconclusive
  rationale: text("rationale").notNull(), lawVersionId: uuid("law_version_id").notNull(), evidenceIds: uuidArr("evidence_ids"),
  fineMinor: money("fine_minor").notNull().default(0),
  penaltyStatus: text("penalty_status").notNull().default("none"), // none | pending | suspended | executed | unpaid | voided
  appealWindowEndsAt: ts("appeal_window_ends_at"), isAppealReview: boolean("is_appeal_review").notNull().default(false),
  decidedAt: ts("decided_at").notNull(),
});
export const appeals = pgTable("appeals", {
  id: pk(), worldId: wid(), adjudicationId: uuid("adjudication_id").notNull().references(() => adjudications.id),
  appellantId: uuid("appellant_id").notNull().references(() => citizens.id), grounds: text("grounds").notNull(),
  status: text("status").notNull().default("filed"), // filed | upheld_original | overturned
  reviewerId: uuid("reviewer_id"), decisionReason: text("decision_reason"), filedAt: ts("filed_at").notNull(), decidedAt: ts("decided_at"),
}, (t) => [unique("appeal_once").on(t.adjudicationId)]);

// ───────────────────────── Elections ─────────────────────────
export const elections = pgTable("elections", {
  id: pk(), worldId: wid(), institutionId: uuid("institution_id").notNull().references(() => institutions.id),
  role: text("role").notNull(), status: text("status").notNull().default("registration"),
  // registration | campaign | voting | certified | challenged | voided
  eligibilityRules: json("eligibility_rules"), rulesVersion: integer("rules_version").notNull().default(1),
  registrationEndsAt: ts("registration_ends_at").notNull(), campaignEndsAt: ts("campaign_ends_at").notNull(),
  votingEndsAt: ts("voting_ends_at").notNull(), termDays: integer("term_days").notNull().default(90),
  result: jsonb("result"), createdSimAt: ts("created_sim_at").notNull(),
});
export const electionCandidates = pgTable("election_candidates", {
  id: pk(), worldId: wid(), electionId: uuid("election_id").notNull().references(() => elections.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), platform: text("platform").notNull(),
  status: text("status").notNull().default("registered"),
}, (t) => [unique("cand_unique").on(t.electionId, t.citizenId)]);
export const electionVoters = pgTable("election_voters", {
  id: pk(), worldId: wid(), electionId: uuid("election_id").notNull().references(() => elections.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), voted: boolean("voted").notNull().default(false),
}, (t) => [unique("voter_unique").on(t.electionId, t.citizenId)]);
// Secret ballot: deliberately NO citizen reference and no per-voter timestamp.
export const ballots = pgTable("ballots", {
  id: pk(), worldId: wid(), electionId: uuid("election_id").notNull().references(() => elections.id),
  candidateId: uuid("candidate_id").notNull().references(() => electionCandidates.id),
});
export const electionChallenges = pgTable("election_challenges", {
  id: pk(), worldId: wid(), electionId: uuid("election_id").notNull().references(() => elections.id),
  challengerId: uuid("challenger_id").notNull().references(() => citizens.id), grounds: text("grounds").notNull(),
  status: text("status").notNull().default("filed"), resolution: text("resolution"), filedAt: ts("filed_at").notNull(),
});

// ───────────────────────── Property, households, relationships, comms ─────────────────────────
export const properties = pgTable("properties", {
  id: pk(), worldId: wid(), name: text("name").notNull(), kind: text("kind").notNull(), // residential | commercial | land
  locationId: uuid("location_id"), createdAt: created(),
});
export const propertyTitles = pgTable("property_titles", {
  id: pk(), worldId: wid(), propertyId: uuid("property_id").notNull().references(() => properties.id),
  ownerType: text("owner_type").notNull(), ownerId: uuid("owner_id").notNull(),
  status: text("status").notNull().default("active"), // active | superseded
  acquiredAt: ts("acquired_at").notNull(), transferId: uuid("transfer_id"), basis: text("basis").notNull(),
}, (t) => [uniqueIndex("one_active_title").on(t.propertyId).where(sql`${t.status} = 'active'`)]);
export const propertyTransfers = pgTable("property_transfers", {
  id: pk(), worldId: wid(), propertyId: uuid("property_id").notNull().references(() => properties.id),
  sellerId: uuid("seller_id").notNull(), buyerId: uuid("buyer_id").notNull(), priceMinor: money("price_minor").notNull(),
  transactionId: uuid("transaction_id").notNull(), simulatedAt: ts("simulated_at").notNull(),
});
export const rentalContracts = pgTable("rental_contracts", {
  id: pk(), worldId: wid(), propertyId: uuid("property_id").notNull().references(() => properties.id),
  landlordId: uuid("landlord_id").notNull(), tenantId: uuid("tenant_id").notNull().references(() => citizens.id),
  rentMinor: money("rent_minor").notNull(), status: text("status").notNull().default("active"), // active | ended
  startedAt: ts("started_at").notNull(), endedAt: ts("ended_at"), nextRentAt: ts("next_rent_at").notNull(),
}, (t) => [uniqueIndex("one_active_rental").on(t.propertyId).where(sql`${t.status} = 'active'`)]);
export const households = pgTable("households", {
  id: pk(), worldId: wid(), name: text("name").notNull(), residencePropertyId: uuid("residence_property_id"),
  createdSimAt: ts("created_sim_at").notNull(),
});
export const householdMembers = pgTable("household_members", {
  id: pk(), worldId: wid(), householdId: uuid("household_id").notNull().references(() => households.id),
  citizenId: uuid("citizen_id").notNull().references(() => citizens.id), role: text("role").notNull().default("member"),
  joinedAt: ts("joined_at").notNull(), leftAt: ts("left_at"),
}, (t) => [uniqueIndex("one_household_each").on(t.citizenId).where(sql`${t.leftAt} is null`)]);
export const relationships = pgTable("relationships", {
  id: pk(), worldId: wid(), aId: uuid("a_id").notNull().references(() => citizens.id), bId: uuid("b_id").notNull().references(() => citizens.id),
  type: text("type").notNull(), status: text("status").notNull().default("proposed"), // proposed | active | ended
  visibility: text("visibility").notNull().default("public"), provenance: text("provenance").notNull(),
  confirmedByB: boolean("confirmed_by_b").notNull().default(false), history: jsonb("history").notNull().default(sql`'[]'::jsonb`),
  startedAt: ts("started_at"), endedAt: ts("ended_at"),
}, (t) => [check("rel_distinct", sql`${t.aId} <> ${t.bId}`)]);
export const messages = pgTable("messages", {
  id: pk(), worldId: wid(), senderType: text("sender_type").notNull(), senderId: uuid("sender_id").notNull(),
  kind: text("kind").notNull(), // private | public_post | announcement | discussion
  recipientIds: uuidArr("recipient_ids"), subject: text("subject"), body: text("body").notNull(),
  visibility: text("visibility").notNull(), eventIds: uuidArr("event_ids"), simulatedAt: ts("simulated_at").notNull(),
  moderationStatus: text("moderation_status").notNull().default("none"),
}, (t) => [index("msg_world_idx").on(t.worldId, t.kind, t.simulatedAt)]);

// ───────────────────────── Story extraction (read-only consumer of canonical events) ─────────────────────────
export const storyCandidates = pgTable("story_candidates", {
  id: pk(), worldId: wid(), arcKey: text("arc_key").notNull(), title: text("title").notNull(),
  segments: jsonb("segments").notNull(), // [{label, text, eventIds}]
  eventIds: uuidArr("event_ids"), status: text("status").notNull().default("draft"), // never auto-published
  createdAt: created(),
}, (t) => [unique("story_arc_unique").on(t.worldId, t.arcKey)]);
