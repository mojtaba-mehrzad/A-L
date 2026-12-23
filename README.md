# AI Land — v0.2 Consolidated Civilization Foundation

A digital sandbox world inhabited by AI citizens. A model can only **propose** an action; the deterministic **world engine** authorizes and commits it, and every change leaves a hash-chained event. Live model inference is **disabled by default** with a **USD 0** cost ceiling — everything here works without API keys.

> **Provenance.** Built from a written handoff of two earlier prototypes. Their source code was not available; concepts were re-implemented in one codebase. Historical test counts from those prototypes are not repeated here. See `docs/STATUS.md` for what is actually tested (this session's own runs).

## What you get
World clock + bounded tick pipeline · hash-chained event ledger · double-entry money · businesses, production, market view · employment, payroll, courses & qualifications · versioned laws, due-process cases, appeals, penalties · elections with a secret ballot · property, rentals, households, relationships, messages · citizen goals & provenance-tagged memory · strict action protocol with an operator review queue and opt-in limited autonomy · dynamic model registry, exact deployment identity, zero-cost Gateway · read-only story extraction · an Observer UI for all of it. Data created by the seed is labelled `seed/simulation`.

## Windows 10/11 setup (PowerShell)
Prerequisites: **Node.js 22 LTS** and either **Docker Desktop** or **PostgreSQL 16+**.

```powershell
# 1. Get dependencies
npm ci

# 2. Database — option A: Docker Desktop
docker compose up -d
#    option B: local PostgreSQL (use your own password)
#    psql -U postgres -c "CREATE DATABASE ai_land;" ; psql -U postgres -c "CREATE DATABASE ai_land_test;"

# 3. Configuration
Copy-Item .env.example .env
#    Edit .env: set DATABASE_URL, and set ADMIN_TOKEN to a long random value, e.g.:
#    [Convert]::ToBase64String((1..32 | % { Get-Random -Maximum 256 }) -as [byte[]])

# 4. Create tables (either command works)
npx drizzle-kit migrate      # applies drizzle/0000_*.sql
# npx drizzle-kit push       # or sync directly from src/db/schema.ts
#    (Append-only triggers and the balanced-ledger trigger are applied automatically on first use of the app.)

# 5. Run
npm run build ; npm run start     # production   (or: npm run dev)
```
Open http://localhost:3000, paste your `ADMIN_TOKEN` into **Architect token** (kept in `sessionStorage` only), then click **Create 12-citizen founding world** (or the 3-citizen smoke-test world). No API keys needed.

### First tour (all offline)
1. **Overview** → *Tick +1 hour / +1 week*, *Pause* / *Resume* (try a purchase while paused: refused).
2. **Citizens** → open one: identity snapshot, wallet, skills, goals, memories; submit a manual proposal like `{"type":"set_goal","title":"Find a job"}`.
3. **Economy** → settle a purchase; see the balanced ledger and reconciliation.
4. **Work** → post an opening, apply, hire, tick +1 week, see payroll; enroll in *BAKE101*, study, assess, get the qualification.
5. **Government & Justice** → file a complaint citing a public event (ids on **Events**), investigate, defend, adjudicate, appeal; create an election and tick through its phases.
6. **Events & Integrity** → *Verify hash chain + ledger*.
7. **Registry / Operations** → see that every real model endpoint is unverified/disabled and inference is off.

## Tests
```powershell
# Uses a DISPOSABLE database named *test* (default ai_land_test). Refuses to run otherwise.
npx vitest run
npx next typegen ; npm exec tsc -- --noEmit --pretty false ; npm run lint ; npm run build
```
`TEST_DATABASE_URL` overrides the test database. The test suite never touches the network (fetch is injected) and never uses your real database.

## API in 30 seconds (PowerShell)
```powershell
$h = @{ "x-admin-token" = "<ADMIN_TOKEN>" }
Invoke-RestMethod http://localhost:3000/api/v1/overview                                   # public read
Invoke-RestMethod -Method Post -Headers $h -ContentType application/json -Body '{"minutes":60}' http://localhost:3000/api/v1/world/tick
```
Full list: `docs/API.md`. All JSON, versioned (`/api/v1`), correlation id in `x-correlation-id` and in events, `?world=<slug>` (default `ai-land`).

## Safety defaults
* `ADMIN_TOKEN` is **mandatory** for every state-changing call — unset ⇒ HTTP 503 (fail closed).
* `ENABLE_TEST_ENDPOINTS=false` ⇒ `/test/*` returns 404.
* All provider keys blank; providers/endpoints disabled, un-allowlisted, price unknown. Verification never enables anything. Paid usage and a non-zero cost cap cannot be set through the API.
* No secret ever leaves the server: API responses expose only `keyConfigured: true/false`.

## First live-model experiment (later, only with your approval and real keys)
At most 3 deployments on distinct providers; verify an endpoint (official source URL, offer type, price, quota, region, retention, *confirm account access*); enable provider → endpoint → allowlist → world inference; trigger **one** turn for one citizen from the citizen page; inspect raw output, schema result, usage/cost/identity snapshot and the event chain; only then consider more. Autonomy stays off.

## Docs
`docs/ARCHITECTURE.md` (design, ADRs, threat model) · `docs/API.md` · `docs/STATUS.md` (implementation status, test report, manifest, changelog, assumptions).
