"use client";
 
import { useState } from "react";
import { Badge, Btn, Card, Gate, Json, Table } from "../ui";
import { PageTitle } from "../shell";
import { call, useApi, when } from "@/lib/client";

export function EventsView() {
  const [type, setType] = useState(""); const [page, setPage] = useState(1); const [sel, setSel] = useState<any>(null); const [ver, setVer] = useState<any>(null);
  const q = useApi<any>(`events?page=${page}&pageSize=25${type ? `&type=${encodeURIComponent(type)}` : ""}`);
  const verify = async () => setVer(await call("GET", "integrity").catch((e) => ({ error: e.message })));
  return <><PageTitle title="Events & Integrity" sub="Append-only, per-world gap-free sequence with a SHA-256 hash chain. Anonymous viewers see public events only." />
    <Card title="Integrity check" right={<Btn tone="primary" onClick={verify}>Verify hash chain + ledger</Btn>}>{ver ? ver.error ? <p className="text-sm text-red-700">{ver.error}</p> : <div className="text-sm"><p>Events: <Badge tone={ver.events.ok ? "green" : "red"}>{ver.events.ok ? "chain valid" : "PROBLEMS"}</Badge> {ver.events.eventCount} events · head <code className="text-xs">{ver.events.headHash?.slice(0, 16)}…</code></p><p>Ledger: <Badge tone={ver.ledger.ok ? "green" : "red"}>{ver.ledger.ok ? "reconciled" : "MISMATCH"}</Badge> supply = genesis issuance ({ver.ledger.moneySupplyMinor})</p>{ver.events.problems.length > 0 && <Json v={ver.events.problems} />}<p className="mt-1 text-xs text-slate-500">{ver.events.note}</p></div> : <p className="text-sm text-slate-500">Run the check to recompute every hash and reconcile wallets against the ledger.</p>}</Card>
    <div className="flex gap-2"><input className="w-64 rounded border border-slate-300 p-2 text-sm" placeholder="Filter by type prefix, e.g. purchase." value={type} onChange={(e) => { setType(e.target.value); setPage(1); }} /></div>
    <Gate q={q}>{(d) => <Card title={`${d.total} events`}><Table rows={d.rows} empty="No events match." cols={[{ h: "#", c: (e: any) => e.seq }, { h: "Type", c: (e: any) => <button className="text-indigo-700 hover:underline" onClick={() => setSel(e)}><code className="text-xs">{e.type}</code></button> }, { h: "Actor", c: (e: any) => <Badge tone={e.actorType === "architect" ? "violet" : e.actorType === "citizen" ? "blue" : "slate"}>{e.actorType}</Badge> }, { h: "Visibility", c: (e: any) => <Badge tone={e.visibility === "public" ? "green" : "amber"}>{e.visibility}</Badge> }, { h: "Sim time", c: (e: any) => when(e.simulatedAt) }, { h: "Correlation", c: (e: any) => <code className="text-xs">{e.correlationId.slice(0, 8)}</code> }]} />
      <div className="mt-2 flex items-center gap-2"><Btn disabled={page <= 1} onClick={() => setPage(page - 1)}>Prev</Btn><span className="text-xs">page {page}</span><Btn disabled={page * 25 >= d.total} onClick={() => setPage(page + 1)}>Next</Btn></div>
      {sel && <div className="mt-3"><h3 className="text-sm font-semibold">Event #{sel.seq} <code className="text-xs">{sel.id}</code></h3><Json v={{ ...sel, hash: sel.hash, prevHash: sel.prevHash }} /></div>}</Card>}</Gate></>;
}
