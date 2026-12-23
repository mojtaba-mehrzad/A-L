import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { seedWorld, endpointId } from "@/server/seed";
import { handle, __setRateLimits } from "@/server/api/router";
import { mutate, runCtx } from "@/server/core";

__setRateLimits(100000, 100000);
export const ADMIN = "test-admin-token";
export { endpointId, mutate, db, s };

export async function freshWorld(population: 3 | 12 = 12, seed?: number) {
  const slug = `t-${randomUUID().slice(0, 8)}`;
  const r = await seedWorld({ slug, population, seed });
  const byRole = (role: string) => r.citizens.filter((c) => c.role === role);
  return { slug, worldId: r.worldId, citizens: r.citizens, byRole, one: (role: string) => byRole(role)[0] };
}
export async function api(method: string, path: string, o: { world?: string; body?: unknown; token?: string | null; headers?: Record<string, string> } = {}) {
  const url = `http://localhost/api/v1/${path}${o.world ? (path.includes("?") ? "&" : "?") + "world=" + o.world : ""}`;
  const headers: Record<string, string> = { "content-type": "application/json", ...(o.headers ?? {}) };
  if (o.token !== null) headers["x-admin-token"] = o.token ?? ADMIN;
  const res = await handle(new Request(url, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) }));
  return { status: res.status, json: await res.json(), headers: res.headers };
}
export const run = <T>(worldId: string, fn: (tx: Parameters<Parameters<typeof mutate>[2]>[0], w: Parameters<Parameters<typeof mutate>[2]>[1]) => Promise<T & object>, key?: string, request?: unknown) =>
  runCtx({ actorType: "architect", actorId: "test", source: "test" }, () => mutate(worldId, { key, request }, fn as never)) as Promise<T & object & { idempotentReplay?: boolean }>;
export async function walletBal(worldId: string, ownerType: string, ownerId: string) {
  const [w] = await db.select().from(s.wallets).where(and(eq(s.wallets.worldId, worldId), eq(s.wallets.ownerType, ownerType), eq(s.wallets.ownerId, ownerId)));
  return w.balanceMinor;
}
export async function product(worldId: string, sku: string) {
  const [p] = await db.select().from(s.products).where(and(eq(s.products.worldId, worldId), eq(s.products.sku, sku)));
  return p;
}
export async function business(worldId: string, key: string) {
  const [b] = await db.select().from(s.businesses).where(and(eq(s.businesses.worldId, worldId), eq(s.businesses.key, key)));
  return b;
}
export async function stock(bizId: string, productId: string) {
  const [i] = await db.select().from(s.inventory).where(and(eq(s.inventory.ownerType, "business"), eq(s.inventory.ownerId, bizId), eq(s.inventory.productId, productId)));
  return i?.quantity ?? 0;
}
export const errCode = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return (e as { code?: string }).code ?? "UNKNOWN"; } };
export const dbError = async (p: Promise<unknown>) => { try { await p; return ""; } catch (e) { const x = e as { message: string; cause?: { message?: string } }; return `${x.message} ${x.cause?.message ?? ""}`; } };
