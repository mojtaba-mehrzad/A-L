"use client";
 
import Link from "next/link";
import { useState } from "react";
import { Badge, Btn, Card, Gate, Json, OpForm, Short, Table, statusTone } from "../ui";
import { PageTitle } from "../shell";
import { call, money, useApi, useToken, when } from "@/lib/client";

const idLabel = (i: any) => i ? `${i.organization} · ${i.family} ${i.version} via ${i.providerName}${i.isAggregator ? " (aggregator)" : ""}` : "no deployment";
export function CitizensView() {
  const [q, setQ] = useState(""); const r = useApi<any[]>(`citizens${q ? `?q=${encodeURIComponent(q)}` : ""}`);
  return <><PageTitle title="Citizens" sub="Persistent in-world identities. The deployment is the pinned, auditable link to a model endpoint." />
    <input className="w-full max-w-xs rounded border border-slate-300 p-2 text-sm" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />
    <Gate q={r}>{(rows) => <Card><Table rows={rows} empty="No citizens match." cols={[
      { h: "Name", c: (c) => <Link className="font-medium text-indigo-700 hover:underline" href={`/citizens/${c.id}`}>{c.name}</Link> }, { h: "Status", c: (c) => <Badge tone={statusTone(c.status)}>{c.status}{c.enabled ? "" : " · disabled"}</Badge> },
      { h: "Activity", c: (c) => c.activity }, { h: "Balance", c: (c) => money(c.balanceMinor) }, { h: "Roles", c: (c) => c.roles.join(", ") || "—" },
      { h: "Mode", c: (c) => c.autonomyMode }, { h: "Deployment identity (unverified seed pin)", c: (c) => <span className="text-xs">{idLabel(c.deployment?.identity)} {c.deployment && <Badge tone={statusTone(c.deployment.status)}>{c.deployment.status}</Badge>}</span> }]} /></Card>}</Gate></>;
}

export function CitizenDetailView({ id }: { id: string }) {
  const q = useApi<any>(`citizens/${id}`); const ops = useApi<any>("citizens"); const [token] = useToken(); const [out, setOut] = useState("");
  const turn = async () => { try { setOut(JSON.stringify(await call("POST", `citizens/${id}/turn`, {}), null, 1)); } catch (e) { setOut(`Blocked/failed: ${(e as Error).message}\n${JSON.stringify((e as any).details ?? {})}`); } q.reload(); };
  return <Gate q={q}>{(d) => { const c = d.citizen; const dep = d.deployments.find((x: any) => x.status !== "ended");
    return <>
      <PageTitle title={c.name} sub={`${c.key} · ${c.dataLabel}`} />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Profile"><dl className="space-y-1 text-sm"><div>Status: <Badge tone={statusTone(c.status)}>{c.status}</Badge> {!c.enabled && <Badge tone="red">disabled</Badge>}</div><div>Activity: {c.activity} since {when(c.activitySince)}</div><div>Autonomy mode: <b>{c.autonomyMode}</b></div><div>Reputation: {c.reputation}</div><div>Wallet: <b>{money(d.wallet?.balanceMinor)}</b></div><div>Roles: {d.roles.filter((r: any) => r.status === "active").map((r: any) => `${r.role} @ ${r.institution}`).join(", ") || "—"}</div></dl></Card>
        <Card title="Model deployment identity">{dep ? <dl className="space-y-1 text-sm"><div>Creator: {dep.identity.organization}</div><div>Family / version: {dep.identity.family} / {dep.identity.version}</div><div>Provider: {dep.identity.providerName} {dep.identity.isAggregator && <Badge tone="amber">aggregator</Badge>}</div><div>Model id: <code className="text-xs">{dep.identity.modelId}</code></div><div>Status: <Badge tone={statusTone(dep.status)}>{dep.status}</Badge> {dep.pausedReason}</div><div className="text-xs text-slate-500">Reason: {dep.reason}</div></dl> : <p className="text-sm text-slate-500">No live deployment: this citizen is unserved (no fallback model is ever substituted).</p>}
          <div className="mt-2"><Btn disabled={!token} onClick={turn}>Request one model turn</Btn><p className="mt-1 text-xs text-slate-500">Blocked by the zero-cost guard unless every gate is open.</p></div>{out && <pre className="mt-2 max-h-48 overflow-auto rounded bg-slate-100 p-2 text-xs">{out}</pre>}</Card>
        <Card title="Skills & qualifications"><Table rows={d.skills} cols={[{ h: "Skill", c: (s: any) => s.skill }, { h: "Level", c: (s: any) => s.level }, { h: "Provenance", c: (s: any) => <Badge>{s.provenance}</Badge> }]} empty="No skills." />
          <div className="mt-2 text-sm">{d.qualifications.length ? d.qualifications.map((q: any) => <Badge key={q.id} tone="green">{q.code}</Badge>) : <span className="text-slate-500">No qualifications (only institutions can issue them).</span>}</div></Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Goals"><Table rows={d.goals} empty="No goals." cols={[{ h: "Goal", c: (g: any) => g.title }, { h: "Status", c: (g: any) => <Badge tone={statusTone(g.status)}>{g.status}</Badge> }, { h: "Progress", c: (g: any) => `${g.progress}%` }, { h: "Rev.", c: (g: any) => g.revisions.length }]} /></Card>
        <Card title="Employment"><Table rows={d.contracts} empty="Not employed." cols={[{ h: "Title", c: (k: any) => k.title }, { h: "Salary", c: (k: any) => `${money(k.salaryMinor)} / ${k.payFrequencyDays}d` }, { h: "Status", c: (k: any) => <Badge tone={statusTone(k.status)}>{k.status}</Badge> }, { h: "Next pay", c: (k: any) => when(k.nextPayAt) }]} /></Card>
      </div>
      <Card title="Memories (provenance-tagged; canonical events are never rewritten)" right={<Badge>{token ? "architect view incl. private" : "public memories only"}</Badge>}>
        <Table rows={d.memories} empty="No visible memories." cols={[{ h: "Kind", c: (m: any) => <Badge tone="blue">{m.kind}</Badge> }, { h: "Content", c: (m: any) => <span className="text-xs">{m.content}</span> }, { h: "Source", c: (m: any) => m.source }, { h: "Conf.", c: (m: any) => m.confidence }, { h: "Vis.", c: (m: any) => m.visibility }, { h: "Status", c: (m: any) => m.status }, { h: "Events", c: (m: any) => m.eventIds.length }]} /></Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Recent ledger"><Table rows={d.recentLedger} empty="No transactions." cols={[{ h: "Kind", c: (e: any) => e.kind }, { h: "Memo", c: (e: any) => e.memo }, { h: "Amount", c: (e: any) => <span className={e.amountMinor < 0 ? "text-red-700" : "text-emerald-700"}>{money(e.amountMinor)}</span> }]} /></Card>
        <Card title="Deployment history"><Table rows={d.deployments} empty="None." cols={[{ h: "Model", c: (x: any) => x.identity.modelId }, { h: "Provider", c: (x: any) => x.identity.providerSlug }, { h: "Status", c: (x: any) => <Badge tone={statusTone(x.status)}>{x.status}</Badge> }, { h: "Since", c: (x: any) => when(x.startedAt) }]} /></Card>
      </div>
      {token && <>
        <Card title="Latest observation (what this citizen would perceive)">{d.latestObservation ? <Json v={d.latestObservation.content} /> : <p className="text-sm text-slate-500">None yet. Observations are generated during ticks.</p>}</Card>
        <Card title="Operator controls"><div className="grid gap-3 lg:grid-cols-2">
          <OpForm title="Status & autonomy" path={`citizens/${id}/controls`} confirm="Apply this change? It is logged as an Architect action." onDone={q.reload} fields={[{ name: "status", label: "Status", type: "select", optional: true, options: ["active", "suspended", "inactive"].map((v) => ({ value: v, label: v })) }, { name: "autonomyMode", label: "Autonomy mode", type: "select", optional: true, options: ["manual", "operator_approved", "limited_autonomous"].map((v) => ({ value: v, label: v })) }, { name: "reason", label: "Reason" }]} />
          <OpForm title="Submit manual proposal (clearly labelled operator_manual)" path="proposals" fixed={{ citizenId: id }} onDone={q.reload} submit="Record proposal" fields={[{ name: "rawOutput", label: "Raw model-style output (JSON)", type: "textarea", placeholder: '{"type":"set_goal","title":"Find a job"}' }]} /></div>
          <div className="mt-3"><h3 className="mb-1 text-sm font-semibold">Proposals</h3><Table rows={d.proposals} empty="No proposals." cols={[{ h: "Id", c: (p: any) => <Short id={p.id} /> }, { h: "Source", c: (p: any) => p.source }, { h: "Action", c: (p: any) => p.actionType ?? "—" }, { h: "Status", c: (p: any) => <Badge tone={statusTone(p.status)}>{p.status}</Badge> }, { h: "Error", c: (p: any) => <span className="text-xs">{p.schemaError}</span> }]} /></div></Card></>}
      <p className="text-xs text-slate-500">Operators list size: {ops.data?.length ?? "…"} citizens in this world.</p>
    </>; }}</Gate>;
}
