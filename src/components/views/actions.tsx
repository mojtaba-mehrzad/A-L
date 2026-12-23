"use client";
 
import { Badge, Btn, Card, Gate, OpForm, Table, statusTone, useCitizenOptions } from "../ui";
import { PageTitle } from "../shell";
import { call, useApi, useToken, when } from "@/lib/client";
import { useState } from "react";

export function ActionsView() {
  const [token] = useToken(); const q = useApi<any[]>(token ? "proposals" : null); const cit = useCitizenOptions(); const [msg, setMsg] = useState("");
  const decide = async (id: string, decision: "approve" | "reject") => { if (decision === "approve" && !window.confirm("Approve and execute through the world engine?")) return; try { const r = await call<any>("POST", `proposals/${id}/decision`, { decision }); setMsg(`${r.status}: ${r.feedback ?? ""}`); } catch (e) { setMsg((e as Error).message); } q.reload(); };
  return <><PageTitle title="Action Queue" sub="Model output is data, not authority. Raw text is stored verbatim, strictly schema-validated, then checked against identity, permissions and world rules by the engine." />
    {!token ? <Card tone="warn"><p className="text-sm">The queue contains restricted records. Enter the Architect token to view it.</p></Card> : <Gate q={q}>{(rows) => <>
      <Card title="Proposals" right={<Btn onClick={q.reload}>Refresh</Btn>}><Table rows={rows} empty="No proposals yet. Submit a manual proposal below, or use a citizen page." cols={[{ h: "Citizen", c: (p: any) => p.citizenName }, { h: "Source", c: (p: any) => <Badge tone={p.source === "model_gateway" ? "violet" : "slate"}>{p.source}</Badge> }, { h: "Action", c: (p: any) => p.actionType ?? "—" }, { h: "Raw output (verbatim)", c: (p: any) => <code className="block max-w-md truncate text-xs" title={p.rawOutput}>{p.rawOutput}</code> }, { h: "Status", c: (p: any) => <Badge tone={statusTone(p.status)}>{p.status}</Badge> }, { h: "Schema error", c: (p: any) => <span className="text-xs text-red-700">{p.schemaError}</span> }, { h: "At", c: (p: any) => when(p.createdAt) },
        { h: "Decision", c: (p: any) => p.status === "pending_review" ? <div className="flex gap-1"><Btn tone="primary" onClick={() => decide(p.id, "approve")}>Approve</Btn><Btn onClick={() => decide(p.id, "reject")}>Reject</Btn></div> : "—" }]} />{msg && <p className="mt-2 rounded bg-slate-100 p-2 text-xs">{msg}</p>}</Card>
      <Card title="Submit manual proposal (labelled operator_manual — not a model call)"><OpForm title="Record proposal" path="proposals" onDone={q.reload} fields={[{ name: "citizenId", label: "Citizen", type: "select", options: cit }, { name: "rawOutput", label: "Raw output JSON", type: "textarea", placeholder: '{"type":"purchase","productId":"…","quantity":1}' }]} /><p className="mt-2 text-xs text-slate-500">Allowed types: noop, set_goal, update_goal, purchase, apply_job, resign, enroll_course, study, send_message, file_complaint, submit_defense, register_candidate, cast_vote, remember_fact, propose_relationship, respond_relationship. Unknown fields (price, balance, penalty, votes…) are rejected.</p></Card></>}</Gate>}</>;
}
