"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { Badge } from "./ui";
import { useApi, useToken, useWorldSlug, when } from "@/lib/client";

const NAV: [string, string][] = [["/", "Overview"], ["/citizens", "Citizens"], ["/work", "Work & Education"], ["/economy", "Economy & Ledger"], ["/civic", "Government & Justice"], ["/society", "Property & Society"], ["/registry", "Model Registry"], ["/actions", "Action Queue"], ["/events", "Events & Integrity"], ["/operations", "Operations & Budget"], ["/story", "Story (read-only)"], ["/status", "Status & Architecture"]];

export function Shell({ children }: { children: ReactNode }) {
  const path = usePathname(); const [token, setToken] = useToken(); const [world, setWorld] = useWorldSlug();
  const o = useApi<any>("overview");  
  const w = o.data?.world;
  return <div className="min-h-screen md:flex">
    <aside className="border-b border-slate-200 bg-slate-900 p-4 text-slate-200 md:min-h-screen md:w-60 md:border-b-0">
      <div className="mb-4"><div className="text-lg font-bold text-white">AI Land</div><div className="text-xs text-slate-400">Observer · v0.2 foundation</div></div>
      <nav className="flex flex-wrap gap-1 md:flex-col">{NAV.map(([href, label]) => <Link key={href} href={href} className={`rounded px-2 py-1.5 text-sm ${path === href || (href !== "/" && path.startsWith(href)) ? "bg-indigo-600 text-white" : "hover:bg-slate-800"}`}>{label}</Link>)}</nav>
    </aside>
    <div className="flex-1">
      <header className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-white px-4 py-2 text-sm">
        {w ? <><Badge tone={w.status === "running" ? "green" : "amber"}>{w.status}</Badge><span className="font-medium">{w.name}</span><span className="text-slate-500">sim time {when(w.simulatedAt)} · tick {w.tickNo}</span><Badge tone="amber">{w.dataLabel}</Badge>
          <Badge tone={w.inferenceEnabled ? "red" : "green"}>{w.inferenceEnabled ? "live inference ON" : "inference off · $0"}</Badge></> : <span className="text-slate-500">No world loaded</span>}
        <div className="ml-auto flex items-center gap-2">
          <label className="text-xs text-slate-500">World <input className="ml-1 w-24 rounded border border-slate-300 p-1 text-xs" value={world} onChange={(e) => setWorld(e.target.value)} /></label>
          <label className="text-xs text-slate-500">Architect token <input type="password" autoComplete="off" className="ml-1 w-36 rounded border border-slate-300 p-1 text-xs" placeholder="session only" value={token} onChange={(e) => setToken(e.target.value)} /></label>
          <Badge tone={token ? "blue" : "slate"}>{token ? "architect view" : "public view"}</Badge>
        </div>
      </header>
      <main className="mx-auto max-w-7xl space-y-4 p-4">{children}</main>
    </div>
  </div>;
}
export const PageTitle = ({ title, sub }: { title: string; sub?: string }) => <div><h1 className="text-xl font-bold text-slate-900">{title}</h1>{sub && <p className="text-sm text-slate-600">{sub}</p>}</div>;
