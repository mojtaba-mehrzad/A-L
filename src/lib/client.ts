"use client";
// Browser API client. The admin token lives only in sessionStorage (never in the bundle, HTML, or URLs).
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

function store(key: string, area: "session" | "local", fallback = "") {
  const listeners = new Set<() => void>();
  const st = () => (area === "session" ? window.sessionStorage : window.localStorage);
  return {
    get: () => (typeof window === "undefined" ? fallback : st().getItem(key) ?? fallback),
    set: (v: string) => { st().setItem(key, v); listeners.forEach((l) => l()); },
    subscribe: (l: () => void) => { listeners.add(l); window.addEventListener("storage", l); return () => { listeners.delete(l); window.removeEventListener("storage", l); }; },
    fallback,
  };
}
const tokenStore = store("ai-land-admin-token", "session");
const worldStore = store("ai-land-world", "local", "ai-land");
export const useToken = () => [useSyncExternalStore(tokenStore.subscribe, tokenStore.get, () => ""), tokenStore.set] as const;
export const useWorldSlug = () => [useSyncExternalStore(worldStore.subscribe, worldStore.get, () => "ai-land"), worldStore.set] as const;

export class ApiError extends Error { constructor(public code: string, message: string, public details?: unknown) { super(message); } }
export async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {  
  const token = tokenStore.get(); const world = worldStore.get();
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`/api/v1/${path}${sep}world=${encodeURIComponent(world)}`, { method, headers: { "content-type": "application/json", ...(token ? { "x-admin-token": token, "x-operator": "observer-ui" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store" });
  const j = await res.json().catch(() => null);
  if (!j || !j.ok) throw new ApiError(j?.error?.code ?? "NETWORK", j?.error?.message ?? `Request failed (${res.status})`, j?.error?.details);
  return j.data as T;
}

export function useApi<T = any>(path: string | null) {  
  const [token] = useToken(); const [world] = useWorldSlug();
  const [n, setN] = useState(0);
  const key = path ? `${path}|${token}|${world}|${n}` : "";
  const [state, setState] = useState<{ key: string; data?: T; error?: ApiError }>({ key: "" });
  useEffect(() => {
    if (!path) return; let alive = true;
    call<T>("GET", path).then((data) => alive && setState({ key, data })).catch((error) => alive && setState({ key, error }));
    return () => { alive = false; };
  }, [path, key]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { data: state.data, error: state.key === key ? state.error : undefined, loading: !!path && state.key !== key, reload };
}
export const money = (n: number | null | undefined) => (n === null || n === undefined ? "—" : `${(n / 100).toFixed(2)} AIL`);
export const when = (d: string | Date | null | undefined) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 16) + "Z" : "—");
