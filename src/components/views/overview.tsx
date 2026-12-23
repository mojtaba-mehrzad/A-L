"use client";
 
import { useState } from "react";
import { Badge, Btn, Card, Gate, Stat, Table } from "../ui";
import { PageTitle } from "../shell";
import { call, useApi, useToken, when } from "@/lib/client";

export function OverviewView() {
  const q = useApi<any>("overview"); const [token] = useToken(); const [msg, setMsg] = useState("");
  const act = async (label: string, path: string, body: unknown, confirm?: string) => {
    if (confirm && !window.confirm(confirm)) return;
    try { const r = await call("POST", path, body); setMsg(`${label}: ok ${JSON.stringify(r).slice(0, 160)}`); } catch (e) { setMsg(`${label}: ${(e as Error).message}`); }
    q.reload();
  };
  return <>
    <PageTitle title="World Overview" sub="Live state from the canonical database. Time advances only through explicit ticks." />
    <Gate q={q}>{(d) => <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 lg:grid-cols-7">
        <Stat label="Citizens" value={d.counts.citizens} sub={`${d.counts.activeCitizens} active`} /><Stat label="Businesses" value={d.counts.activeBusinesses} /><Stat label="Open jobs" value={d.counts.openJobs} />
        <Stat label="Open cases" value={d.counts.openCases} /><Stat label="Pending proposals" value={d.counts.pendingProposals} /><Stat label="Events" value={d.counts.events} /><Stat label="Sim time" value={<span className="text-base">{when(d.world.simulatedAt)}</span>} sub={`tick ${d.world.tickNo}`} />
      </div>
      <Card title="Simulation controls (Architect)" right={<Badge tone={d.world.status === "running" ? "green" : "amber"}>{d.world.status}</Badge>}>
        <div className="flex flex-wrap items-center gap-2">
          <Btn tone="primary" disabled={!token || d.world.status !== "running"} onClick={() => act("tick +1h", "world/tick", { minutes: 60 })}>Tick +1 hour</Btn>
          <Btn disabled={!token || d.world.status !== "running"} onClick={() => act("tick +1d", "world/tick", { minutes: 1440 })}>+1 day</Btn>
          <Btn disabled={!token || d.world.status !== "running"} onClick={() => act("tick +1w", "world/tick", { minutes: 10080 })}>+1 week</Btn>
          {d.world.status === "running" ? <Btn tone="danger" disabled={!token} onClick={() => act("pause", "world/pause", {}, "Pause the world? No simulation mutation will be accepted until resumed.")}>Pause</Btn> : <Btn tone="primary" disabled={!token} onClick={() => act("resume", "world/resume", {})}>Resume</Btn>}
          {!token && <span className="text-xs text-amber-700">Enter the Architect token to operate the world.</span>}
        </div>
        <p className="mt-2 text-xs text-slate-500">A paused world rejects ticks, purchases, hiring, justice and every other simulation mutation. Reads and administrative controls remain available. No tick makes model calls unless inference is explicitly enabled.</p>
        {msg && <p className="mt-2 break-all rounded bg-slate-100 p-2 text-xs">{msg}</p>}
      </Card>
      <Card title="Recent canonical events"><Table rows={d.recentEvents} cols={[{ h: "#", c: (e: any) => e.seq }, { h: "Type", c: (e: any) => <code className="text-xs">{e.type}</code> }, { h: "Actor", c: (e: any) => <Badge tone={e.actorType === "architect" ? "violet" : e.actorType === "citizen" ? "blue" : "slate"}>{e.actorType}</Badge> }, { h: "Simulated at", c: (e: any) => when(e.simulatedAt) }]} empty="No events yet." /></Card>
      <Card title="Hard limits & safety defaults"><ul className="list-disc pl-5 text-sm text-slate-700"><li>Live inference: <b>{d.world.inferenceEnabled ? "ENABLED" : "disabled"}</b>; paid usage: <b>{d.budget?.paidEnabled ? "on" : "off"}</b>; daily cost cap: <b>{d.budget?.dailyCostCapMicros ?? 0} µUSD</b>.</li><li>Autonomy: <b>{d.world.autonomyEnabled ? "enabled (limited mode citizens only)" : "disabled"}</b>. Per tick: {d.budget?.maxCitizensPerTick} citizens, {d.budget?.maxActionsPerTick} actions, {d.budget?.maxCallsPerTick} model calls.</li><li>Event head hash: <code className="text-xs">{d.world.headHash.slice(0, 20)}…</code></li></ul></Card>
    </>}</Gate>
  </>;
}
