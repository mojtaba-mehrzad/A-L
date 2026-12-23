"use client";
 
import { useState } from "react";
import { Badge, Btn, Card, Gate } from "../ui";
import { PageTitle } from "../shell";
import { call, useApi, useToken } from "@/lib/client";

const TONE: Record<string, "green" | "blue" | "amber" | "violet" | "slate"> = { canonical_fact: "green", verified_state: "blue", model_interpretation: "amber", narrative_reconstruction: "violet", fictional_dialogue: "slate" };
export function StoryView() {
  const q = useApi<any[]>("stories"); const [token] = useToken(); const [msg, setMsg] = useState("");
  const run = async () => { try { setMsg(JSON.stringify(await call("POST", "story/extract", {}))); } catch (e) { setMsg((e as Error).message); } q.reload(); };
  return <><PageTitle title="Story Extraction (read-only)" sub="Reads public canonical events and writes only draft candidates to its own table. It cannot change citizens, money, laws, memory or events, and nothing is auto-published." />
    <Card right={<Btn tone="primary" disabled={!token} onClick={run}>Extract candidates</Btn>}><p className="text-sm text-slate-600">Segments are labelled: <Badge tone="green">canonical_fact</Badge> <Badge tone="blue">verified_state</Badge> <Badge tone="amber">model_interpretation</Badge> <Badge tone="violet">narrative_reconstruction</Badge> <Badge>fictional_dialogue</Badge>. v0.2 produces deterministic outlines (no model, no invented dialogue).</p>{msg && <p className="mt-2 text-xs">{msg}</p>}</Card>
    <Gate q={q}>{(rows) => rows.length ? <div className="space-y-3">{rows.map((c: any) => <Card key={c.id} title={c.title} right={<Badge tone="amber">{c.status}</Badge>}><ul className="space-y-1 text-sm">{c.segments.map((s: any, i: number) => <li key={i}><Badge tone={TONE[s.label]}>{s.label}</Badge> <span className="text-slate-700">{s.text}</span></li>)}</ul></Card>)}</div> : <Card><p className="text-sm text-slate-500">No candidates yet. Events must link (same case, election, business…) before a story arc exists. Operate the world, then extract.</p></Card>}</Gate></>;
}
