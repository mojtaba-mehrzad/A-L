// Citizen memory foundation. Memories are derived, provenance-tagged records; they never modify canonical events.
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import * as s from "@/db/schema";
import { AppError, plain, addMinutes, type Tx, type W } from "./core";

export const MEMORY_KINDS = ["working", "episodic_short", "episodic_long", "semantic", "relationship", "commitment"] as const;
export const MEMORY_SOURCES = ["canonical_event", "observation", "model_claim", "consolidation", "operator"] as const;

export type RememberInput = {
  kind?: (typeof MEMORY_KINDS)[number]; content: string; source?: (typeof MEMORY_SOURCES)[number];
  eventIds?: string[]; importance?: number; visibility?: "private" | "shared" | "public"; confidence?: number; relevantSimAt?: Date;
};
export async function remember(tx: Tx, w: W, citizenId: string, o: RememberInput) {
  const source = o.source ?? "canonical_event";
  // Claims made by a model are never stored at full confidence: they are unverified until tied to canonical events.
  const confidence = source === "model_claim" ? Math.min(o.confidence ?? 40, 60) : o.confidence ?? 100;
  const [m] = await tx.insert(s.citizenMemories).values({
    worldId: w.id, citizenId, kind: o.kind ?? "episodic_short", content: o.content.slice(0, 2000), source,
    eventIds: o.eventIds ?? [], importance: o.importance ?? 1, visibility: o.visibility ?? "private",
    confidence, createdSimAt: w.simulatedAt, relevantSimAt: o.relevantSimAt ?? w.simulatedAt,
  }).returning();
  return m;
}

/** Consolidate old short-term episodes into one long-term memory. Sources stay (marked consolidated); events untouched. */
export async function consolidateMemories(tx: Tx, w: W, citizenId: string, o: { olderThanHours?: number; minCount?: number } = {}) {
  const cutoff = addMinutes(w.simulatedAt, -(o.olderThanHours ?? 24) * 60);
  const rows = await tx.select().from(s.citizenMemories).where(and(
    eq(s.citizenMemories.citizenId, citizenId), eq(s.citizenMemories.kind, "episodic_short"),
    eq(s.citizenMemories.status, "active"), lte(s.citizenMemories.createdSimAt, cutoff),
  )).orderBy(asc(s.citizenMemories.createdSimAt)).limit(50).for("update");
  if (rows.length < (o.minCount ?? 3)) return null;
  const eventIds = [...new Set(rows.flatMap((r) => r.eventIds))];
  const long = await remember(tx, w, citizenId, {
    kind: "episodic_long", source: "consolidation", eventIds, importance: Math.max(...rows.map((r) => r.importance)),
    content: `Consolidated ${rows.length} memories: ` + rows.map((r) => r.content).join(" | ").slice(0, 1500),
    confidence: Math.min(...rows.map((r) => r.confidence)),
  });
  for (const r of rows) {
    await tx.update(s.citizenMemories).set({
      status: "consolidated", supersededBy: long.id,
      revisions: sql`${s.citizenMemories.revisions} || ${JSON.stringify([{ at: w.simulatedAt.toISOString(), action: "consolidated", into: long.id }])}::jsonb`,
    }).where(eq(s.citizenMemories.id, r.id));
  }
  return { memoryId: long.id, sources: rows.length };
}

/** Mark a memory obsolete. Content and referenced events are never rewritten (history stays in revisions). */
export async function reviseMemory(tx: Tx, w: W, citizenId: string, memoryId: string, o: { status: "obsolete" | "active"; note: string }) {
  const [m] = await tx.select().from(s.citizenMemories)
    .where(and(eq(s.citizenMemories.id, memoryId), eq(s.citizenMemories.citizenId, citizenId))).for("update");
  if (!m) throw new AppError("MEMORY_NOT_FOUND", "Memory not found", 404);
  await tx.update(s.citizenMemories).set({
    status: o.status,
    revisions: sql`${s.citizenMemories.revisions} || ${JSON.stringify([{ at: w.simulatedAt.toISOString(), action: `status:${o.status}`, note: o.note }])}::jsonb`,
  }).where(eq(s.citizenMemories.id, memoryId));
  return { memoryId, status: o.status };
}

/** Retrieval: relevance = importance, recency, then kind. Indexed relational query (no vector DB). */
export async function retrieveMemories(tx: Tx | typeof import("@/db").db, citizenId: string, limit = 8) {
  return tx.select().from(s.citizenMemories)
    .where(and(eq(s.citizenMemories.citizenId, citizenId), inArray(s.citizenMemories.status, ["active"])))
    .orderBy(desc(s.citizenMemories.importance), desc(s.citizenMemories.createdSimAt)).limit(limit);
}
export { plain };
