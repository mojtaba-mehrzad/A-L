# API reference (v1) — base path `/api/v1`

Envelope: `{ "ok": true, "data": …, "correlationId": "…" }` or `{ "ok": false, "error": { "code", "message", "details" }, "correlationId" }`.
Auth: all non-GET (and `/operations`, `/proposals`, `/citizens/:id/observation`) require header `x-admin-token`; GET without it returns **public** data only. Optional `x-operator`, `x-correlation-id`, `idempotency-key` headers. Bodies ≤ 64 KB; rate limits: 120 writes/min and 20 sensitive ops/min per client. World: `?world=<slug>`. Pagination: `page`, `pageSize` (≤100). Path ids must be UUIDs. Unknown body fields are rejected (422).

## Reads
`GET health|ready` · `overview` · `integrity` · `events` (`type`, `actorType`, `fromSeq`) · `events/verify` · `citizens` (`q`, `status`) · `citizens/:id` · `citizens/:id/observation`† · `registry` · `proposals`† · `economy` · `market` · `work` · `civic` · `cases/:id` (evidence only with token) · `society` · `operations`† · `stories` · `export/story` (public events only, read-only)

## World & operations (Architect)
`POST world/init` `{slug?, population: 3|12, seed?}` · `POST world/pause|resume` · `POST world/tick` `{minutes?, runTurns?}` (idempotent with key) · `POST world/flags` `{inferenceEnabled?, autonomyEnabled?}` · `POST world/announcements` · `PATCH budget` (paid usage/cost cap locked to off/0) · `POST citizens/:id/controls` `{status?, enabled?, autonomyMode?, reason}` · `POST citizens/:id/memories/consolidate` · `POST memories/:id/revise`

## Citizen runtime
`POST proposals` `{citizenId, rawOutput}` (source `operator_manual`) · `POST proposals/:id/decision` `{decision: approve|reject}` · `POST citizens/:id/turn` (one gateway call; blocked unless every guard allows)

## Registry & deployments
`POST registry/endpoints/:id/verify` (evidence only) · `PATCH registry/endpoints/:id` · `PATCH providers/:id` · `POST providers/:id/health-check` (no network) · `POST deployments` · `POST deployments/migrate` · `POST deployments/:id/status`

## Economy / work / justice / society (Architect-operated; citizens act via proposals)
`POST purchases` · `businesses` · `businesses/:id/products|expenses|close|recipes` · `products/:id/price` · `production/start` · `jobs/openings` · `jobs/applications` · `jobs/applications/:id/decision` · `contracts/:id/end|leave` · `courses` · `enrollments` · `enrollments/:id/study|assess` · `laws` · `cases` · `cases/:id/investigation|evidence|defense|hearing|adjudication` · `adjudications/:id/appeal` · `appeals/:id/decision` · `institutions/:id/roles` · `roles/:id/end` · `elections` · `elections/:id/candidates|votes|challenges` · `challenges/:id/resolution` · `properties` · `properties/:id/transfer|rentals` · `rentals/:id/end` · `households` · `households/leave` · `relationships` · `relationships/:id/respond` · `messages` · `story/extract`

## Test-only (404 unless `ENABLE_TEST_ENDPOINTS=true`, plus token)
`POST test/seed` · `POST test/reset` `{slug, confirm: slug}`

## Stable error codes (selection)
`UNAUTHORIZED` 401 · `ADMIN_AUTH_NOT_CONFIGURED` 503 · `WORLD_PAUSED` 409 · `IDEMPOTENCY_CONFLICT` 409 · `VALIDATION_ERROR` 422 · `RATE_LIMITED` 429 · `PAYLOAD_TOO_LARGE` 413 · `INSUFFICIENT_FUNDS|INSUFFICIENT_STOCK|INSUFFICIENT_INPUTS` 409 · `CONFLICT_OF_INTEREST` 422 · `EVIDENCE_NOT_ADMISSIBLE` 422 · `PENALTY_NOT_AUTHORIZED` 422 · `INFERENCE_BLOCKED` 403 · `IDENTITY_MISMATCH` 409 · `DEPLOYMENT_UNAVAILABLE` 409 · `PROVIDER_FAILURE` 502 · `CONSTRAINT_VIOLATION` 409.
