"use client";
import { Badge, Card, Table } from "../ui";
import { PageTitle } from "../shell";

const ROWS: [string, string, string][] = [
  ["World core: simulated clock, bounded tick pipeline, scheduled events, pause semantics", "Implemented and tested", "tests/world.test.ts"],
  ["Event ledger: gap-free sequence, SHA-256 chain, append-only triggers, verification", "Implemented and tested", "world.test.ts"],
  ["Accounting: double-entry, deferred balance trigger, non-negative wallets, reconciliation, genesis-only issuance", "Implemented and tested", "economy.test.ts"],
  ["Purchases, idempotency, concurrency (oversell/overdraw)", "Implemented and tested", "economy.test.ts"],
  ["Businesses, products, expenses, production orders, closure, market view", "Implemented and tested", "economy.test.ts"],
  ["Employment, applications, contracts, payroll (+arrears), courses, qualifications", "Implemented and tested", "employment.test.ts"],
  ["Law & justice: versioned laws, cases, evidence/custody, defense, adjudication, appeals, penalties", "Implemented and tested", "civic.test.ts"],
  ["Elections with secret ballot, snapshot roll, certification, challenges", "Implemented and tested", "civic.test.ts"],
  ["Property titles, sales, rentals, households, relationships", "Implemented and tested", "civic.test.ts"],
  ["Model registry, deployments, migration, zero-cost Gateway (mock/injected fetch only)", "Implemented and tested", "gateway.test.ts"],
  ["Live provider inference with real keys", "Blocked by external dependency", "no API keys; never exercised"],
  ["Citizen memory (provenance, consolidation, visibility), goals", "Implemented and tested", "memory-story.test.ts"],
  ["Action protocol, proposal queue, limited autonomy (off by default)", "Implemented and tested", "api.test.ts"],
  ["Story extraction (read-only deterministic outlines)", "Implemented and tested", "memory-story.test.ts"],
  ["Admin auth (fail-closed), rate/size limits, visibility filtering", "Implemented and tested", "api.test.ts"],
  ["Observer UI pages", "Implemented but not browser/accessibility tested", "manual use only"],
  ["Multi-user RBAC, external hash anchoring, separate DB owner role", "Designed but not implemented", "docs/ARCHITECTURE.md"],
  ["Taxes, loans, health, aging, underground economy, councils legislating", "Deferred", "roadmap"],
  ["3D client, avatars, publishing pipeline", "Deferred", "roadmap"],
];
const tone = (s: string) => (s.startsWith("Implemented and") ? "green" : s.startsWith("Implemented but") ? "amber" : s.startsWith("Blocked") ? "red" : "slate") as "green" | "amber" | "red" | "slate";
export function StatusView() {
  return <><PageTitle title="Status & Architecture" sub="Honest implementation status for AI Land v0.2. Test coverage references are to files in tests/." />
    <Card title="Architecture in one paragraph"><p className="text-sm text-slate-700">A modular monolith (Next.js App Router + PostgreSQL + Drizzle + Zod). Every state change takes the world row lock, validates rules in a domain service, mutates state and appends a hash-chained event in the same transaction. Models can only <i>propose</i>; the engine authorizes and commits. Routes are thin adapters; the Observer reads the same API. See docs/ARCHITECTURE.md.</p></Card>
    <Card title="Feature status"><Table rows={ROWS.map(([f, s, e], i) => ({ id: String(i), f, s, e }))} cols={[{ h: "Feature", c: (r) => r.f }, { h: "Status", c: (r) => <Badge tone={tone(r.s)}>{r.s}</Badge> }, { h: "Evidence", c: (r) => <span className="text-xs text-slate-500">{r.e}</span> }]} /></Card></>;
}
