"use client";
import { useState, type ReactNode } from "react";
import { ApiError, call, useApi, useToken, useWorldSlug } from "@/lib/client";

export const Card = ({ title, children, right, tone }: { title?: string; children: ReactNode; right?: ReactNode; tone?: "warn" }) => (
  <section className={`rounded-lg border bg-white p-4 shadow-sm ${tone === "warn" ? "border-amber-300 bg-amber-50" : "border-slate-200"}`}>
    {(title || right) && <div className="mb-3 flex items-center justify-between gap-2"><h2 className="text-sm font-semibold uppercase tracking-wide text-slate-600">{title}</h2>{right}</div>}
    {children}
  </section>
);
export const Badge = ({ children, tone = "slate" }: { children: ReactNode; tone?: "slate" | "green" | "red" | "amber" | "blue" | "violet" }) => {
  const c = { slate: "bg-slate-100 text-slate-700", green: "bg-emerald-100 text-emerald-800", red: "bg-red-100 text-red-800", amber: "bg-amber-100 text-amber-800", blue: "bg-sky-100 text-sky-800", violet: "bg-violet-100 text-violet-800" }[tone];
  return <span className={`inline-block rounded px-1.5 py-0.5 text-xs font-medium ${c}`}>{children}</span>;
};
export const statusTone = (s: string) => (["active", "running", "paid", "executed", "passed", "certified", "completed", "hired", "ok", "verified", "open"].includes(s) ? "green" : ["paused", "suspended", "pending_review", "pending", "filed", "investigating", "registration", "campaign", "voting", "in_progress", "assessed", "unverified", "discovered", "proposed"].includes(s) ? "amber" : ["failed", "rejected", "rejected_schema", "terminated", "closed", "voided", "arrears", "blocked", "inactive", "ended", "unpaid"].includes(s) ? "red" : "slate") as "green" | "amber" | "red" | "slate";
export const Stat = ({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) => (
  <div className="rounded-lg border border-slate-200 bg-white p-3"><div className="text-xs uppercase text-slate-500">{label}</div><div className="mt-1 text-2xl font-semibold text-slate-900">{value}</div>{sub && <div className="text-xs text-slate-500">{sub}</div>}</div>
);
export const Btn = ({ children, onClick, tone = "default", disabled, type = "button" }: { children: ReactNode; onClick?: () => void; tone?: "default" | "danger" | "primary"; disabled?: boolean; type?: "button" | "submit" }) => (
  <button type={type} disabled={disabled} onClick={onClick} className={`rounded px-3 py-1.5 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50 ${tone === "danger" ? "bg-red-600 text-white hover:bg-red-700" : tone === "primary" ? "bg-indigo-600 text-white hover:bg-indigo-700" : "bg-slate-200 text-slate-900 hover:bg-slate-300"}`}>{children}</button>
);
export function Table<T extends Record<string, any>>({ rows, cols, empty = "Nothing here yet." }: { rows: T[]; cols: { h: string; c: (r: T) => ReactNode }[]; empty?: string }) {  
  if (!rows.length) return <p className="rounded border border-dashed border-slate-300 p-4 text-center text-sm text-slate-500">{empty}</p>;
  return <div className="overflow-x-auto"><table className="min-w-full text-left text-sm"><thead><tr className="border-b border-slate-200 text-xs uppercase text-slate-500">{cols.map((c) => <th key={c.h} className="px-2 py-1.5 font-medium">{c.h}</th>)}</tr></thead>
    <tbody>{rows.map((r, i) => <tr key={(r.id as string) ?? i} className="border-b border-slate-100 align-top hover:bg-slate-50">{cols.map((c) => <td key={c.h} className="px-2 py-1.5">{c.c(r)}</td>)}</tr>)}</tbody></table></div>;
}
export const Short = ({ id }: { id?: string | null }) => <code className="rounded bg-slate-100 px-1 text-xs" title={id ?? ""}>{id ? id.slice(0, 8) : "—"}</code>;

/** Loading / error / empty-world handling shared by all pages. */
export function Gate<T>({ q, children }: { q: { data?: T; error?: ApiError; loading: boolean; reload: () => void }; children: (d: T) => ReactNode }) {
  if (q.error?.code === "WORLD_NOT_FOUND") return <InitWorld onDone={q.reload} />;
  if (q.error) return <Card tone="warn"><p className="text-sm font-medium text-amber-900">Could not load: {q.error.message}</p><p className="text-xs text-amber-800">Code: {q.error.code}. {q.error.code === "FORBIDDEN" && "This view needs the Architect token (top right)."}</p><div className="mt-2"><Btn onClick={q.reload}>Retry</Btn></div></Card>;
  if (!q.data) return <p className="animate-pulse p-6 text-sm text-slate-500">Loading…</p>;
  return <>{children(q.data)}</>;
}
export function InitWorld({ onDone }: { onDone: () => void }) {
  const [token] = useToken(); const [world] = useWorldSlug(); const [msg, setMsg] = useState(""); const [busy, setBusy] = useState(false);
  const init = async (population: 3 | 12) => { setBusy(true); setMsg(""); try { await call("POST", "world/init", { slug: world, population }); onDone(); } catch (e) { setMsg((e as Error).message); } setBusy(false); };
  return <Card title="Initialize a deterministic demo world">
    <p className="mb-2 text-sm text-slate-600">No world named <b>{world}</b> exists yet. Everything created is labelled <Badge tone="amber">seed/simulation</Badge>. Roles and wealth come from a seeded PRNG (never from model benchmark rank). No API keys or external model calls are needed.</p>
    {!token && <p className="mb-2 text-sm text-amber-700">Enter the Architect token (top right) first.</p>}
    <div className="flex gap-2"><Btn tone="primary" disabled={!token || busy} onClick={() => init(12)}>Create 12-citizen founding world</Btn><Btn disabled={!token || busy} onClick={() => init(3)}>Create 3-citizen smoke-test world</Btn></div>
    {msg && <p className="mt-2 text-sm text-red-700">{msg}</p>}
  </Card>;
}

export type Field = { name: string; label: string; type?: "text" | "number" | "textarea" | "select" | "checkbox"; options?: { value: string; label: string }[]; optional?: boolean; placeholder?: string; defaultValue?: string };
/** Generic operator form: posts to the API, shows the actual result/error, confirms consequential actions. */
export function OpForm({ title, method = "POST", path, fields, fixed, confirm, onDone, submit = "Submit", transform }: { title: string; method?: "POST" | "PATCH"; path: string; fields: Field[]; fixed?: Record<string, unknown>; confirm?: string; onDone?: () => void; submit?: string; transform?: (v: Record<string, unknown>) => Record<string, unknown> }) {
  const [token] = useToken(); const [vals, setVals] = useState<Record<string, string | boolean>>(() => Object.fromEntries(fields.map((f) => [f.name, f.defaultValue ?? (f.type === "checkbox" ? false : "")])));
  const [res, setRes] = useState<{ ok: boolean; text: string } | null>(null); const [busy, setBusy] = useState(false);
  const go = async () => {
    if (confirm && !window.confirm(confirm)) return;
    const body: Record<string, unknown> = { ...fixed };
    for (const f of fields) { const v = vals[f.name]; if (v === "" && f.optional) continue; body[f.name] = f.type === "number" ? Number(v) : v; }
    setBusy(true); setRes(null);
    let p = path;
    for (const m of path.matchAll(/:(\w+)/g)) { p = p.replace(m[0], String(body[m[1]] ?? "")); delete body[m[1]]; }
    if (/\/\//.test(p) || p.endsWith("/")) { setRes({ ok: false, text: "Select every required item first." }); setBusy(false); return; }
    try { const out = await call(method, p, transform ? transform(body) : body); setRes({ ok: true, text: JSON.stringify(out).slice(0, 300) }); onDone?.(); } catch (e) { setRes({ ok: false, text: `${(e as ApiError).code ?? "ERROR"}: ${(e as Error).message}` }); }
    setBusy(false);
  };
  return <form className="space-y-2 rounded border border-slate-200 bg-slate-50 p-3" onSubmit={(e) => { e.preventDefault(); void go(); }}>
    <h3 className="text-sm font-semibold">{title}</h3>
    <div className="grid gap-2 sm:grid-cols-2">{fields.map((f) => <label key={f.name} className={`text-xs text-slate-600 ${f.type === "textarea" ? "sm:col-span-2" : ""}`}>{f.label}{f.optional && " (optional)"}
      {f.type === "select" ? <select className="mt-0.5 block w-full rounded border border-slate-300 bg-white p-1.5 text-sm" value={String(vals[f.name])} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })}><option value="">— select —</option>{f.options?.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
        : f.type === "textarea" ? <textarea className="mt-0.5 block w-full rounded border border-slate-300 p-1.5 font-mono text-sm" rows={3} placeholder={f.placeholder} value={String(vals[f.name])} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })} />
        : f.type === "checkbox" ? <input type="checkbox" className="ml-2" checked={!!vals[f.name]} onChange={(e) => setVals({ ...vals, [f.name]: e.target.checked })} />
        : <input className="mt-0.5 block w-full rounded border border-slate-300 p-1.5 text-sm" type={f.type === "number" ? "number" : "text"} placeholder={f.placeholder} value={String(vals[f.name])} onChange={(e) => setVals({ ...vals, [f.name]: e.target.value })} />}</label>)}</div>
    <div className="flex items-center gap-3"><Btn type="submit" tone="primary" disabled={busy || !token}>{busy ? "Working…" : submit}</Btn>{!token && <span className="text-xs text-amber-700">Architect token required</span>}</div>
    {res && <p className={`break-all rounded p-2 text-xs ${res.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-800"}`}>{res.ok ? "✓ " : "✗ "}{res.text}</p>}
  </form>;
}
export function Json({ v }: { v: unknown }) { return <pre className="max-h-64 overflow-auto rounded bg-slate-900 p-2 text-xs text-slate-100">{JSON.stringify(v, null, 2)}</pre>; }
export function useCitizenOptions() { const q = useApi<any[]>("citizens"); return (q.data ?? []).map((c) => ({ value: c.id as string, label: `${c.name} (${c.key})` })); }  
export function useWorldStatus() { return useApi<any>("overview"); }  
