// Integrity verification: event hash chain and ledger reconciliation. Read-only.
import { asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { eventHash } from "./core";

export async function verifyEvents(worldId: string) {
  const [w] = await db.select().from(s.worlds).where(eq(s.worlds.id, worldId));
  const rows = await db.select().from(s.events).where(eq(s.events.worldId, worldId)).orderBy(asc(s.events.seq));
  const problems: { seq: number; problem: string }[] = [];
  let prev = "GENESIS"; let expected = 1;
  for (const e of rows) {
    if (e.seq !== expected) { problems.push({ seq: e.seq, problem: `sequence gap/reorder: expected ${expected}` }); expected = e.seq; }
    if (e.prevHash !== prev) problems.push({ seq: e.seq, problem: "prev_hash does not match previous event hash" });
    const h = eventHash({ worldId: e.worldId, seq: e.seq, type: e.type, schemaVersion: e.schemaVersion, simulatedAt: e.simulatedAt, actorType: e.actorType, actorId: e.actorId, source: e.source, correlationId: e.correlationId, causationEventId: e.causationEventId, visibility: e.visibility, payload: e.payload, prevHash: e.prevHash });
    if (h !== e.hash) problems.push({ seq: e.seq, problem: "hash mismatch (event content altered)" });
    prev = e.hash; expected++;
  }
  if (w && w.eventSeq !== rows.length) problems.push({ seq: w.eventSeq, problem: `head sequence ${w.eventSeq} != event count ${rows.length} (deletion?)` });
  if (w && w.headHash !== prev) problems.push({ seq: rows.length, problem: "world head hash does not match last event" });
  return { ok: problems.length === 0, eventCount: rows.length, headHash: w?.headHash ?? null, hashVersion: 1, problems,
    note: "Hash chain + append-only triggers detect tampering by application users; a database superuser could rewrite and re-hash. External anchoring is future work." };
}

export async function reconcileLedger(worldId: string) {
  const wallets = await db.select().from(s.wallets).where(eq(s.wallets.worldId, worldId));
  const sums = await db.select({ walletId: s.ledgerEntries.walletId, total: sql<number>`coalesce(sum(${s.ledgerEntries.amountMinor}),0)::bigint` })
    .from(s.ledgerEntries).where(eq(s.ledgerEntries.worldId, worldId)).groupBy(s.ledgerEntries.walletId);
  const unbalanced = await db.execute(sql`select transaction_id, sum(amount_minor)::bigint as total from ledger_entries where world_id = ${worldId} group by transaction_id having sum(amount_minor) <> 0`);
  const map = new Map(sums.map((x) => [x.walletId, Number(x.total)]));
  const mismatches = wallets.filter((w) => w.balanceMinor !== (map.get(w.id) ?? 0)).map((w) => ({ walletId: w.id, label: w.label, projection: w.balanceMinor, ledger: map.get(w.id) ?? 0 }));
  const genesis = wallets.find((w) => w.ownerType === "system" && w.ownerId === "genesis");
  const circulating = wallets.filter((w) => !(w.ownerType === "system" && w.ownerId === "genesis")).reduce((a, w) => a + w.balanceMinor, 0);
  const issued = genesis ? -genesis.balanceMinor : 0;
  const total = wallets.reduce((a, w) => a + w.balanceMinor, 0);
  return {
    ok: mismatches.length === 0 && unbalanced.rows.length === 0 && circulating === issued && total === 0,
    walletCount: wallets.length, mismatches, unbalancedTransactions: unbalanced.rows,
    moneySupplyMinor: circulating, genesisIssuedMinor: issued, unexplainedMinor: circulating - issued,
    note: "Money supply must equal genesis issuance; the sum of all wallets (incl. the genesis counter-account) must be zero.",
  };
}
