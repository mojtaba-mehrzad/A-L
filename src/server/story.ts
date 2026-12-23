// Story extraction: READ-ONLY consumer of canonical public events. It writes only to story_candidates (its own table),
// never to citizens, money, assets, laws, relationships, memory, events or any canonical state. Nothing is auto-published.
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";

export type Segment = { label: "canonical_fact" | "verified_state" | "model_interpretation" | "narrative_reconstruction" | "fictional_dialogue"; text: string; eventIds: string[] };
const summarize = (e: { seq: number; type: string; payload: unknown }) => {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const keys = Object.entries(p).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).slice(0, 4).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join(", ");
  return `#${e.seq} ${e.type}${keys ? ` (${keys})` : ""}`;
};
const ARC_KEYS = ["caseId", "electionId", "businessId", "contractId", "propertyId"] as const;

export async function extractStories(worldId: string) {
  const evs = await db.select().from(s.events).where(and(eq(s.events.worldId, worldId), eq(s.events.visibility, "public"))).orderBy(asc(s.events.seq));
  const arcs = new Map<string, typeof evs>();
  for (const e of evs) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    for (const k of ARC_KEYS) if (typeof p[k] === "string") { const key = `${k.replace("Id", "")}:${p[k]}`; arcs.set(key, [...(arcs.get(key) ?? []), e]); }
  }
  const out: { arcKey: string; title: string; segments: Segment[]; eventIds: string[] }[] = [];
  for (const [arcKey, list] of arcs) {
    if (list.length < 2) continue; // a story needs at least two linked canonical events
    const kind = arcKey.split(":")[0];
    const segments: Segment[] = list.slice(0, 30).map((e) => ({ label: "canonical_fact", text: summarize(e), eventIds: [e.id] }));
    segments.push({ label: "narrative_reconstruction", text: `Outline (deterministic, no model used): this ${kind} arc runs from "${list[0].type}" to "${list[list.length - 1].type}" across ${list.length} recorded events. Motives and dialogue are not recorded and are not inferred.`, eventIds: [list[0].id, list[list.length - 1].id] });
    out.push({ arcKey, title: `${kind[0].toUpperCase()}${kind.slice(1)} arc ${arcKey.split(":")[1].slice(0, 8)}`, segments, eventIds: list.map((e) => e.id) });
  }
  for (const a of out)
    await db.insert(s.storyCandidates).values({ worldId, arcKey: a.arcKey, title: a.title, segments: a.segments, eventIds: a.eventIds, status: "draft" })
      .onConflictDoUpdate({ target: [s.storyCandidates.worldId, s.storyCandidates.arcKey], set: { segments: a.segments, eventIds: a.eventIds, title: a.title } });
  return { candidates: out.length, status: "draft (never auto-published)" };
}
