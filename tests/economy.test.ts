import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { api, business, db, dbError, errCode, freshWorld, product, run, s, stock, walletBal } from "./helpers";
import { purchase, closeBusiness, startProduction, ensureWallet, postLedger } from "@/server/economy";
import { reconcileLedger, verifyEvents } from "@/server/integrity";
import { tick } from "@/server/tick";
import { runCtx } from "@/server/core";

const buy = (worldId: string, buyerId: string, productId: string, quantity: number, key?: string, buyerType: "citizen" | "business" = "citizen") =>
  run(worldId, (tx, w) => purchase(tx, w, { buyerType, buyerId, productId, quantity }), key, { buyerType, buyerId, productId, quantity });
const T = (worldId: string, minutes: number) => runCtx({ actorType: "architect" }, () => tick(worldId, { minutes }));
const eventCount = async (worldId: string) => Number((await db.execute(sql`select count(*)::int c from events where world_id = ${worldId}`)).rows[0].c);

describe("purchases", () => {
  it("settles atomically at the server-side price with balanced ledger and an event", async () => {
    const w = await freshWorld(12);
    const buyer = w.one("resident"); const bread = await product(w.worldId, "BREAD"); const bakery = await business(w.worldId, "daily-loaf");
    const b0 = await walletBal(w.worldId, "citizen", buyer.id), s0 = await walletBal(w.worldId, "business", bakery.id), st0 = await stock(bakery.id, bread.id);
    const r = await api("POST", "purchases", { world: w.slug, body: { buyerType: "citizen", buyerId: buyer.id, productId: bread.id, quantity: 3 } });
    expect(r.status).toBe(200); expect(r.json.data.totalMinor).toBe(360);
    expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(b0 - 360);
    expect(await walletBal(w.worldId, "business", bakery.id)).toBe(s0 + 360);
    expect(await stock(bakery.id, bread.id)).toBe(st0 - 3);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
    const ev = await db.select().from(s.events).where(eq(s.events.id, r.json.data.eventId));
    expect(ev[0].type).toBe("purchase.completed");
  });
  it("rejects client-supplied price/authoritative fields", async () => {
    const w = await freshWorld(12); const bread = await product(w.worldId, "BREAD");
    const before = await eventCount(w.worldId);
    const r = await api("POST", "purchases", { world: w.slug, body: { buyerType: "citizen", buyerId: w.one("resident").id, productId: bread.id, quantity: 1, priceMinor: 1 } });
    expect(r.status).toBe(422); expect(r.json.error.code).toBe("VALIDATION_ERROR");
    expect(await eventCount(w.worldId)).toBe(before);
  });
  it("insufficient funds / insufficient stock fail with no partial state", async () => {
    const w = await freshWorld(12); const buyer = w.one("resident");
    const repair = await product(w.worldId, "REPAIR"); const bread = await product(w.worldId, "BREAD"); const bakery = await business(w.worldId, "daily-loaf");
    const snapshot = async () => JSON.stringify([await walletBal(w.worldId, "citizen", buyer.id), await stock(bakery.id, bread.id), await eventCount(w.worldId), (await reconcileLedger(w.worldId)).walletCount]);
    const before = await snapshot();
    expect(await errCode(buy(w.worldId, buyer.id, repair.id, 10000))).toBe("INSUFFICIENT_FUNDS");
    expect(await errCode(buy(w.worldId, buyer.id, bread.id, 41))).toBe("INSUFFICIENT_STOCK");
    expect(await errCode(buy(w.worldId, buyer.id, bread.id, 0))).toBe("INVALID_QUANTITY");
    expect(await snapshot()).toBe(before);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
  });
  it("blocks self-purchase, unknown products, inactive buyers and frozen wallets", async () => {
    const w = await freshWorld(12); const bakery = await business(w.worldId, "daily-loaf"); const bread = await product(w.worldId, "BREAD");
    expect(await errCode(buy(w.worldId, bakery.ownerCitizenId, bread.id, 1))).toBe("SELF_PURCHASE");
    expect(await errCode(buy(w.worldId, w.one("resident").id, "11111111-1111-4111-8111-111111111111", 1))).toBe("PRODUCT_NOT_FOUND");
    const res = w.one("resident");
    await db.update(s.wallets).set({ frozen: true }).where(eq(s.wallets.ownerId, res.id));
    expect(await errCode(buy(w.worldId, res.id, bread.id, 1))).toBe("WALLET_FROZEN");
    await db.update(s.wallets).set({ frozen: false }).where(eq(s.wallets.ownerId, res.id));
    await db.update(s.citizens).set({ status: "suspended" }).where(eq(s.citizens.id, res.id));
    expect(await errCode(buy(w.worldId, res.id, bread.id, 1))).toBe("CITIZEN_INACTIVE");
  });
  it("concurrent purchases cannot oversell stock", async () => {
    const w = await freshWorld(12); const bread = await product(w.worldId, "BREAD"); const bakery = await business(w.worldId, "daily-loaf");
    const buyers = w.citizens.filter((c) => c.id !== bakery.ownerCitizenId).slice(0, 8);
    const res = await Promise.allSettled(buyers.map((b) => buy(w.worldId, b.id, bread.id, 10)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(4);
    expect(await stock(bakery.id, bread.id)).toBe(0);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
  });
  it("concurrent purchases cannot overdraw a wallet", async () => {
    const w = await freshWorld(12); const buyer = w.one("resident"); const repair = await product(w.worldId, "REPAIR");
    const bal = await walletBal(w.worldId, "citizen", buyer.id); const can = Math.floor(bal / 500);
    const res = await Promise.allSettled(Array.from({ length: can + 3 }, () => buy(w.worldId, buyer.id, repair.id, 1)));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(can);
    expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(bal - can * 500);
  });
  it("idempotency: duplicate returns original outcome without double charge; different payload conflicts", async () => {
    const w = await freshWorld(12); const buyer = w.one("resident"); const bread = await product(w.worldId, "BREAD");
    const b0 = await walletBal(w.worldId, "citizen", buyer.id);
    const a = await buy(w.worldId, buyer.id, bread.id, 2, "idem-key-0001"); const b = await buy(w.worldId, buyer.id, bread.id, 2, "idem-key-0001");
    expect(b.idempotentReplay).toBe(true); expect(b.purchaseId).toBe(a.purchaseId);
    expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(b0 - 240);
    expect(await errCode(buy(w.worldId, buyer.id, bread.id, 3, "idem-key-0001"))).toBe("IDEMPOTENCY_CONFLICT");
    const dup = await Promise.allSettled([buy(w.worldId, buyer.id, bread.id, 1, "idem-key-0002"), buy(w.worldId, buyer.id, bread.id, 1, "idem-key-0002")]);
    expect(dup.every((d) => d.status === "fulfilled")).toBe(true);
    expect(await walletBal(w.worldId, "citizen", buyer.id)).toBe(b0 - 240 - 120);
  });
  it("business-to-business purchase (input supply) works and stays reconciled", async () => {
    const w = await freshWorld(12); const bakery = await business(w.worldId, "daily-loaf"); const flour = await product(w.worldId, "FLOUR");
    await buy(w.worldId, bakery.id, flour.id, 10, undefined, "business");
    expect(await stock(bakery.id, flour.id)).toBe(10);
    expect((await reconcileLedger(w.worldId)).ok).toBe(true);
  });
});

describe("database-level money invariants", () => {
  it("rejects unbalanced ledger entries at commit", async () => {
    const w = await freshWorld(3); const [wl] = await db.select().from(s.wallets).where(eq(s.wallets.worldId, w.worldId)).limit(1);
    const msg = await dbError(db.transaction(async (tx) => {
      const [t] = await tx.insert(s.ledgerTransactions).values({ worldId: w.worldId, kind: "bad", simulatedAt: new Date() }).returning();
      await tx.insert(s.ledgerEntries).values({ worldId: w.worldId, transactionId: t.id, walletId: wl.id, amountMinor: 100 });
    }));
    expect(msg).toMatch(/AI_LAND_UNBALANCED_LEDGER/);
  });
  it("rejects negative balances/inventory and refuses unbalanced postLedger", async () => {
    const w = await freshWorld(3); const c = w.citizens[0];
    expect(await dbError(db.update(s.wallets).set({ balanceMinor: -1 }).where(eq(s.wallets.ownerId, c.id)))).toMatch(/wallet_nonneg|check/);
    const flour = await product(w.worldId, "FLOUR");
    expect(await dbError(db.update(s.inventory).set({ quantity: -1 }).where(eq(s.inventory.productId, flour.id)))).toMatch(/inv_nonneg|check/);
    const a = await run(w.worldId, async (tx, wl) => { const x = await ensureWallet(tx, w.worldId, "citizen", c.id, "x"); return { id: x.id, code: await errCode(postLedger(tx, wl, { kind: "t", memo: "", entries: [{ walletId: x.id, amount: 5 }] })) }; });
    expect(a.code).toBe("UNBALANCED_LEDGER");
  });
  it("money supply always equals genesis issuance (no unexplained creation)", async () => {
    const w = await freshWorld(12);
    await T(w.worldId, 10080); await T(w.worldId, 10080);
    const r = await reconcileLedger(w.worldId);
    expect(r.unexplainedMinor).toBe(0); expect(r.mismatches).toHaveLength(0); expect(r.ok).toBe(true);
  });
});

describe("production", () => {
  const setup = async () => {
    const w = await freshWorld(12); const bakery = await business(w.worldId, "daily-loaf"); const flour = await product(w.worldId, "FLOUR"); const bread = await product(w.worldId, "BREAD");
    const [recipe] = await db.select().from(s.productionRecipes).where(eq(s.productionRecipes.businessId, bakery.id));
    return { w, bakery, flour, bread, recipe };
  };
  it("consumes inputs only if available, creates output only on completion", async () => {
    const { w, bakery, flour, bread, recipe } = await setup();
    expect(await errCode(run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 2 })))).toBe("INSUFFICIENT_INPUTS");
    await buy(w.worldId, bakery.id, flour.id, 10, undefined, "business");
    const st = await run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 2 }));
    expect(await stock(bakery.id, flour.id)).toBe(6); expect(await stock(bakery.id, bread.id)).toBe(40);
    await T(w.worldId, 60); expect(await stock(bakery.id, bread.id)).toBe(40);
    await T(w.worldId, 200); expect(await stock(bakery.id, bread.id)).toBe(50);
    await T(w.worldId, 600); expect(await stock(bakery.id, bread.id)).toBe(50); // not completed twice
    const evs = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'production.completed'`);
    expect(evs).toHaveLength(1); expect(st.orderId).toBeTruthy();
  });
  it("failed production (capacity, skill, worker) rolls back; concurrent production cannot overspend inputs", async () => {
    const { w, bakery, flour, recipe } = await setup();
    await buy(w.worldId, bakery.id, flour.id, 4, undefined, "business");
    expect(await errCode(run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 11 })))).toBe("CAPACITY_EXCEEDED");
    expect(await errCode(run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 1, workerCitizenId: w.one("resident").id })))).toBe("WORKER_NOT_EMPLOYED");
    expect(await stock(bakery.id, flour.id)).toBe(4);
    const res = await Promise.allSettled([1, 2].map(() => run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 2 }))));
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await stock(bakery.id, flour.id)).toBe(0);
  });
  it("closure is blocked while production runs; closed business cannot produce; cash is liquidated through the ledger", async () => {
    const { w, bakery, flour, recipe } = await setup();
    await buy(w.worldId, bakery.id, flour.id, 4, undefined, "business");
    await run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 1 }));
    expect(await errCode(run(w.worldId, (tx, wl) => closeBusiness(tx, wl, { businessId: bakery.id, reason: "test" })))).toBe("OPEN_PRODUCTION");
    await T(w.worldId, 600);
    const owner0 = await walletBal(w.worldId, "citizen", bakery.ownerCitizenId); const cash = await walletBal(w.worldId, "business", bakery.id);
    const c = await run(w.worldId, (tx, wl) => closeBusiness(tx, wl, { businessId: bakery.id, reason: "owner decision" }));
    expect(c.businessId).toBe(bakery.id);
    expect(await walletBal(w.worldId, "citizen", bakery.ownerCitizenId)).toBe(owner0 + cash);
    expect(await errCode(run(w.worldId, (tx, wl) => startProduction(tx, wl, { businessId: bakery.id, recipeId: recipe.id, runs: 1 })))).toBe("BUSINESS_NOT_ACTIVE");
    expect((await reconcileLedger(w.worldId)).ok).toBe(true); expect((await verifyEvents(w.worldId)).ok).toBe(true);
  });
});
