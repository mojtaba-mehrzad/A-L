# AI Land v0.2 — Architecture, Domain Model and ADRs

> Basis: this release was built from a **handoff document**, not from the earlier Sonnet/Kimi source repositories (unavailable in this session). Concepts were re-implemented in one coherent codebase; nothing was merged or copied from those archives.

## 1. Shape of the system
Modular monolith: Next.js (App Router) + React + TypeScript + PostgreSQL + Drizzle + Zod. Route handlers are thin adapters (`src/server/api/router.ts`); all rules live in domain services (`src/server/*.ts`); the Observer UI consumes the same versioned API.

| Module | File | Responsibility |
|---|---|---|
| World Core | `core.ts` | errors, request context (correlation id/actor), deterministic ids, event ledger, world lock, idempotent `mutate()` |
| Integrity | `integrity.ts`, guards in `core.ts` | hash-chain verification, ledger reconciliation, DB triggers |
| Scheduler | `tick.ts` | bounded tick pipeline, scheduled events, world controls |
| Economy | `economy.ts` | wallets, double-entry ledger, purchases, businesses, production, market view |
| Employment/Education | `employment.ts` | openings, applications, contracts, payroll, courses, qualifications |
| Law & Justice | `civic.ts` | laws, cases, evidence & custody, defense, adjudication, appeals, penalties |
| Society | `society.ts` | property/rental, households, relationships, messages, roles, elections |
| Citizen runtime | `actions.ts`, `memory.ts` | goals, observations, strict action protocol, proposal pipeline, autonomy, memory |
| Registry + Gateway | `gateway.ts`, `registry-data.ts` | model registry ops, deployments/migration, zero-cost guard, adapters |
| Story | `story.ts` | read-only extraction into its own table |
| Read models | `queries.ts` | server-side visibility filtering |

## 2. Core invariants (ADRs)
**ADR-1 One transaction authority.** Every mutation runs through `mutate(worldId, …)`: `BEGIN` → `SELECT … FOR UPDATE` on the world row → idempotency check → paused check → domain function → events appended in the *same* transaction → `COMMIT`. The world lock is always taken first, so lock order is uniform (no deadlocks), event sequence allocation is gap-free, and concurrent purchases/ticks serialize per world. Row locks (`FOR UPDATE`) and CHECK constraints remain as defense in depth. Trade-off: per-world write throughput is serialized (acceptable for a simulation; revisit when scaling to many worlds/citizens).

**ADR-2 Model output is untrusted data.** Raw output is stored verbatim → parsed by closed Zod schemas (`z.strictObject`; unknown fields such as `price`, `balance`, `penalty`, `votes` are *rejected*, not stripped) → citizen/deployment identity → permission → world rules → atomic commit → event → feedback memory. Failed actions are recorded with feedback; a model claiming it did something never changes state.

**ADR-3 Money.** Integer minor units. Only `postLedger()` moves money: balanced entries (checked in code **and** by a deferred constraint trigger at commit), wallets locked in id order, non-negative (CHECK) except the system *genesis* counter-account. New money exists only via `mint()` (genesis → wallet). `reconcileLedger()` proves wallets = ledger sums and money supply = genesis issuance. Payroll, tuition, rent, fines and sales are all ledger transactions.

**ADR-4 Event ledger.** `events(world_id, seq)` gap-free; `hash = sha256(canonical_json({v:1, world, seq, type, schemaVersion, simulatedAt, actor, source, correlationId, causation, visibility, payload, prevHash}))`. `recorded_at` is excluded from the hash (clock precision). Triggers block UPDATE/DELETE/TRUNCATE on `events`, `ledger_*`, `evidence_custody`, `ballots` (bypass only via the guarded reset path `ai_land.allow_reset`). `verifyEvents` detects alteration, deletion, reordering, gaps, bad `prev_hash`, inconsistent head. **Residual risk:** a DB superuser can disable triggers and re-hash; external anchoring is future work.

**ADR-5 Simulated time.** `worlds.simulated_at` changes only inside `tick()`. A tick advances `minutes` (default 60, max 7 days). No wall-clock timer exists.

**ADR-6 Identity vs deployment.** Citizen ≠ deployment. `citizen_deployments.identity` is an immutable snapshot (creator, family, version, provider, aggregator flag, model id, route, endpoint). Every inference row stores that snapshot. Migration is a separate audited event (`deployment.migrated`, reason ≥10 chars, old+new identity, actor). Outages pause the deployment after 3 consecutive failures; there is **no fallback** of any kind. Seeded citizens are pinned to *unverified, disabled* candidates; assets/memory never transfer on migration.

**ADR-7 Zero-cost by default.** `evaluateGuard()` is a pure function: world switch, provider switch, endpoint switch, allowlist, HTTPS, key present, known price, known offer type, *fresh* evidence matching the offer type **and** confirmed account access, quotas, daily call limit, paid-off, USD 0 cap. Mock provider is test-only (`NODE_ENV=test` or `ALLOW_MOCK_PROVIDER=true`). Network calls happen **outside** DB transactions (post-commit turn phase).

**ADR-8 Visibility is a server concern.** `public | restricted | private` on events/memories/messages/relationships/cases. Anonymous readers get public data only; the Architect token unlocks audit views. Private message bodies never enter event payloads.

**ADR-9 Admin auth fails closed.** All non-GET routes require `x-admin-token` (constant-time compare). If `ADMIN_TOKEN` is unset the API answers 503 `ADMIN_AUTH_NOT_CONFIGURED`. Test seed/reset routes additionally require `ENABLE_TEST_ENDPOINTS=true` (404 otherwise). Actor abstraction (`ctx().actorType/actorId`) leaves room for RBAC.

**ADR-10 Citizen vs operator actions.** Operator routes emit `actor_type=architect`. Proposals executed through the pipeline emit `actor_type=citizen`, `source=proposal:<id>`.

## 3. Simulation tick pipeline (`tick.ts`)
1. Acquire world lock; reject if paused (idempotency replay is still honored).
2. Advance simulated time; create `tick_runs` row.
3. Claim due `scheduled_events` (`FOR UPDATE SKIP LOCKED`, status flip, savepoint per event): production completion, case finalization/penalty execution, election phases, announcements.
4. Payroll (≤4 periods per contract, arrears recorded once per period) and rent.
5. Select a bounded, fairly rotating citizen set (`maxCitizensPerTick`, ordered by `last_observed_tick`): deterministic activity state (sleep/work/study/leisure).
6. Generate observations from authorized data (time-budget guarded); consolidate old short-term memories.
7. Bounded limited-autonomy execution of whitelisted pending model proposals (`maxActionsPerTick`, per citizen cap).
8. Append `world.tick` summary event; store steps/timings.
9. *(After commit, optional, outside the lock)* bounded model turns (`maxCallsPerTick`) if inference is enabled and every guard allows.

While paused: ticks, purchases, hiring, justice, elections, etc. are rejected (`WORLD_PAUSED`). Allowed: all reads, pause/resume, world flags, budget, citizen controls, registry/provider/deployment administration, rejecting proposals, idempotent replays.

## 4. Domain notes
* **Employment:** eligibility (skill level, qualification) re-validated at hire; qualifications only via institution assessment (`assess`) — no self-claims; contracts: active ⇄ on_leave → resigned | terminated; paid leave; business closure terminates contracts.
* **Production:** recipe inputs are consumed at start (locked rows), outputs appear only on the scheduled completion; initial stock is a declared initialization logged in `product.listed`.
* **Justice:** authority by institution role (police investigates, judiciary adjudicates, different judge hears appeals); conflict screen covers party status, active relationships, shared household, employment ties; model reasoning is inadmissible; witness statements are labelled testimony; upheld outcomes need evidence from the case; fines ≤ the law version's maximum; penalties execute after the appeal window via the scheduler; appeal suspends, overturn voids, upheld executes; appeal reviews are final in v0.2.
* **Elections:** rule snapshot per election; voter roll snapshot at voting start; atomic duplicate prevention; ballots have no voter column; tally hash in the certification event; plurality with seeded tie-break; challenges can void (never edit) results.
* **Property:** unique partial index = one active title; sale = ledger + title swap in one transaction; rental never changes title and encumbers sale.
* **Open decisions** (world name, culture, currency design, licensing, family rules, health, surveillance, registry refresh cadence, migration policy for unchanged artifacts, newcomer entry) are deliberately *not* decided; v0.2 uses a labelled neutral demo world and configurable defaults.

## 5. Threat model (summary)
| Threat | Mitigation | Residual |
|---|---|---|
| Model injects authority (price, balance, votes) | strict schemas; server-computed values; engine commits | prompt-injection can still make a model *propose* bad actions → operator review / whitelist |
| Duplicate/replayed requests | idempotency keys + fingerprints | keys are not expiring |
| Race conditions | world lock first, row locks, CHECKs | single-writer per world |
| History tampering | triggers + hash chain | superuser can rewrite; external anchoring TODO |
| Secret leakage | keys env-only, status booleans in API, no key in logs | operator machine security |
| Spend | guard default-deny, USD 0 cap, paid toggle locked off in budget API | provider-side billing surprises if an endpoint is mis-verified by a human |
| Brute-force admin token | constant-time compare, rate limits (in-memory, per process) | single shared token, no user accounts/RBAC |
| Oversized payloads | 64 KB body cap, field max lengths | — |
Use a separate DB owner/app role in production (not done in the dev setup).

## 6. Schema
65 tables in `src/db/schema.ts` (one per implemented workflow; no empty placeholders). Registry tables are global; everything else carries `world_id` with cascade delete for the guarded reset. Migrations: `drizzle/*.sql` (generated) + idempotent integrity guards applied by `ensureGuards()` on first use.

## 7. Roadmap (not implemented)
Taxes & public budgets, credit/loans, professional licensing, council legislation workflow, audit institution actions, health/aging, informal economy, communities, registry auto-refresh from official sources, multi-user RBAC, external hash anchoring, richer story pipeline (with model-assisted *labelled* interpretation), 3D/isometric client.
