# Implementation status, test report, manifest, changelog

Legend: **IT** implemented & tested · **IN** implemented, not tested · **P** partial · **D** designed only · **X** deferred · **B** blocked externally.

## Status
| Area | State | Notes |
|---|---|---|
| Clock, tick pipeline, scheduled events, pause semantics | IT | 8 ordered steps, bounded citizens/actions/time; duplicate & concurrent tick safe |
| Event ledger + integrity verification | IT | alteration/deletion/reorder detection; DB triggers |
| Double-entry ledger, reconciliation, genesis-only issuance | IT | deferred balance trigger tested |
| Purchases, idempotency, concurrency | IT | oversell/overdraw races |
| Businesses, production, expenses, closure, market view | IT | no taxes/credit |
| Employment, payroll, arrears, education, qualifications | IT | |
| Laws, cases, evidence/custody, defense, hearing, adjudication, appeals, penalties | IT | v0.2 appeal reviews are final |
| Elections (secret ballot, snapshot, certification, challenges) | IT | plurality + seeded tie-break only |
| Property/rental/households/relationships/messages | IT | no mortgages/taxes/disputes |
| Institutions & roles | P | seeded by rule or election; appointment API exists; no budgets/terms enforcement/removal workflow |
| Registry, deployments, migration, zero-cost Gateway | IT | adapters verified with injected fetch only |
| Live provider calls | B | no API keys; **never exercised** |
| Registry auto-refresh from official sources | D | manual verification only |
| Memory (provenance, consolidation, visibility), goals | IT | relational retrieval, no vectors |
| Action protocol, proposal queue, limited autonomy | IT | autonomy off by default |
| Story extraction | IT | deterministic outlines; no model-assisted interpretation yet |
| Admin auth, limits, visibility | IT | single shared token; in-memory rate limiter (per process) |
| Observer UI (12 pages) | IN | production build passes; no browser/a11y/device tests |
| Multi-user RBAC, hash anchoring, split DB roles | D | |
| Taxes, loans, health, informal economy, council legislation, 3D | X | |

## Test report (this session's own runs)
Environment: Linux sandbox, Node 22.23, PostgreSQL (local), Vitest 3.2.7. **Not run on Windows**; not run against live providers.
* `npx vitest run` → **7 files, 90 tests passed** (world 12, economy 14, employment 6, civic 13, gateway 27, api 13, memory-story 5).
* `npx next typegen` ✓ · `tsc --noEmit` ✓ (0 errors) · `eslint .` ✓ (0 errors/warnings after `--fix`) · `npm run build` ✓ · `build_and_start` ✓ (see final response).
User-run commands for Windows are in README.

## Delivery manifest
`src/db/schema.ts` (65 tables) · `src/server/{core,integrity,economy,employment,civic,society,actions,memory,gateway,registry-data,tick,seed,story,queries}.ts` · `src/server/api/router.ts` · `src/app/api/v1/[[...path]]/route.ts`, `src/app/api/health/route.ts` · `src/components/{shell,ui}.tsx`, `src/components/views/*.tsx`, `src/app/**/page.tsx` · `src/lib/client.ts` · `tests/*` · `drizzle/0000_ai_land_v0_2_foundation.sql` · `drizzle.config.ts`, `vitest.config.ts`, `docker-compose.yml`, `.env.example` · `README.md`, `docs/*`.

## Assumptions (reversible)
* Neutral demo world, currency "AIL" (minor unit = 1/100), start date 2040-01-02 08:00Z, seed 741103. No lore is canon.
* Roles/wealth/skills come from a seeded PRNG shuffle; model benchmark rank is never used. No family/lineage is assigned.
* Only citizens 0–2 of the seed map to historical candidate models, cycled across all citizens; all pins are unverified/disabled placeholders.
* Fines go to the public treasury; fines ≤ the law version maximum; elections: plurality, 3-day challenge window.
* Operator routes let the Architect act on behalf of entities for demonstration; events label them `architect`.
* The test mock provider is deterministic and is **not** a model citizen.

## Known limitations & risks
Per-world write serialization; rate limiter is per-process memory; observation rows accumulate (no retention policy); `drizzle-kit generate` migration does not contain trigger DDL (applied at runtime by `ensureGuards`); DB superuser can bypass integrity; UI untested on devices/screen readers; case "hearing" is optional; relationships don't yet influence behavior beyond conflict checks.

## Changelog
**0.2.0** — new canonical schema (65 tables), tick pipeline, scheduler, employment/payroll/education, production, market view, law & justice with appeals, elections, property/households/relationships/messages, memory & goals, strict action protocol & autonomy controls, Gateway with zero-cost guard & explicit migration, story extraction, mandatory admin auth, rate/size limits, Observer UI, 90 tests.
