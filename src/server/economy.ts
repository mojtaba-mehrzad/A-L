// Economy & accounting: wallets, double-entry ledger, purchases, businesses, production, market view.
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import * as s from "@/db/schema";
import { AppError, addDays, addMinutes, detId, emit, plain, requireBusiness, requireCitizen, type Tx, type W } from "./core";
import { remember } from "./memory";
import { db } from "@/db";

type Entry = { walletId: string; amount: number };

export async function ensureWallet(tx: Tx, worldId: string, ownerType: string, ownerId: string, label: string, allowNegative = false) {
  await tx.insert(s.wallets).values({ worldId, ownerType, ownerId, label, allowNegative }).onConflictDoNothing();
  const [w] = await tx.select().from(s.wallets).where(and(eq(s.wallets.worldId, worldId), eq(s.wallets.ownerType, ownerType), eq(s.wallets.ownerId, ownerId)));
  return w;
}
export async function walletOf(tx: Tx, worldId: string, ownerType: string, ownerId: string) {
  const [w] = await tx.select().from(s.wallets).where(and(eq(s.wallets.worldId, worldId), eq(s.wallets.ownerType, ownerType), eq(s.wallets.ownerId, ownerId)));
  if (!w) throw new AppError("WALLET_NOT_FOUND", `No wallet for ${ownerType}`, 404);
  return w;
}

/** The only function that moves money. Balanced, locked, non-negative, frozen-aware. */
export async function postLedger(tx: Tx, w: W, o: { kind: string; memo: string; entries: Entry[] }) {
  const net = new Map<string, number>();
  for (const e of o.entries) {
    if (!Number.isSafeInteger(e.amount) || e.amount === 0) throw new AppError("INVALID_AMOUNT", "Ledger amounts must be non-zero integers (minor units)");
    net.set(e.walletId, (net.get(e.walletId) ?? 0) + e.amount);
  }
  const total = [...net.values()].reduce((a, b) => a + b, 0);
  if (total !== 0) throw new AppError("UNBALANCED_LEDGER", `Ledger transaction must sum to zero (got ${total})`, 422);
  const ids = [...net.keys()].sort();
  const locked = await tx.select().from(s.wallets).where(inArray(s.wallets.id, ids)).orderBy(s.wallets.id).for("update");
  if (locked.length !== ids.length) throw new AppError("WALLET_NOT_FOUND", "Unknown wallet in ledger transaction", 404);
  for (const wl of locked) {
    if (wl.worldId !== w.id) throw new AppError("CROSS_WORLD", "Wallet belongs to another world", 403);
    const delta = net.get(wl.id)!;
    if (wl.frozen && delta !== 0) throw new AppError("WALLET_FROZEN", `Wallet '${wl.label}' is frozen`, 409);
    if (!wl.allowNegative && wl.balanceMinor + delta < 0)
      throw new AppError("INSUFFICIENT_FUNDS", `Wallet '${wl.label}' has insufficient funds`, 409);
  }
  const [t] = await tx.insert(s.ledgerTransactions).values({
    worldId: w.id, kind: o.kind, memo: o.memo, simulatedAt: w.simulatedAt,
  }).returning({ id: s.ledgerTransactions.id });
  await tx.insert(s.ledgerEntries).values([...net.entries()].map(([walletId, amountMinor]) => ({ worldId: w.id, transactionId: t.id, walletId, amountMinor })));
  for (const [walletId, delta] of net) {
    await tx.update(s.wallets).set({ balanceMinor: sql`${s.wallets.balanceMinor} + ${delta}` }).where(eq(s.wallets.id, walletId));
  }
  return t.id;
}
/** Genesis issuance: the ONLY source of new money. Counter-entry sits on the system genesis wallet (negative by design). */
export async function mint(tx: Tx, w: W, toWalletId: string, amount: number, memo: string) {
  const g = await ensureWallet(tx, w.id, "system", "genesis", "Genesis issuance (counter-account)", true);
  return postLedger(tx, w, { kind: "genesis", memo, entries: [{ walletId: g.id, amount: -amount }, { walletId: toWalletId, amount }] });
}
export const treasuryWallet = (tx: Tx, worldId: string) => ensureWallet(tx, worldId, "system", "treasury", "Public treasury");

// ───────── purchases ─────────
export type PurchaseInput = { buyerType: "citizen" | "business"; buyerId: string; productId: string; quantity: number };
export async function purchase(tx: Tx, w: W, i: PurchaseInput) {
  if (!Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 10000) throw new AppError("INVALID_QUANTITY", "Quantity must be a positive integer");
  const [p] = await tx.select().from(s.products).where(and(eq(s.products.id, i.productId), eq(s.products.worldId, w.id)));
  if (!p || !p.active) throw new AppError("PRODUCT_NOT_FOUND", "Product not found or inactive", 404);
  const seller = await requireBusiness(tx, w.id, p.businessId);
  if (seller.status !== "active") throw new AppError("SELLER_NOT_ACTIVE", `Seller business is ${seller.status}`, 409);
  let buyerWallet;
  if (i.buyerType === "citizen") {
    const c = await requireCitizen(tx, w.id, i.buyerId);
    if (seller.ownerCitizenId === c.id) throw new AppError("SELF_PURCHASE", "A citizen cannot buy from their own business", 422);
    buyerWallet = await walletOf(tx, w.id, "citizen", c.id);
  } else {
    const b = await requireBusiness(tx, w.id, i.buyerId);
    if (b.status !== "active") throw new AppError("BUYER_NOT_ACTIVE", `Buyer business is ${b.status}`, 409);
    if (b.id === seller.id) throw new AppError("SELF_PURCHASE", "A business cannot buy from itself", 422);
    buyerWallet = await walletOf(tx, w.id, "business", b.id);
  }
  const unit = p.priceMinor; // server-side canonical price: never client/model supplied
  const total = unit * i.quantity;
  if (p.kind !== "service") {
    const [inv] = await tx.select().from(s.inventory).where(and(eq(s.inventory.ownerType, "business"), eq(s.inventory.ownerId, seller.id), eq(s.inventory.productId, p.id))).for("update");
    if (!inv || inv.quantity < i.quantity) throw new AppError("INSUFFICIENT_STOCK", `Only ${inv?.quantity ?? 0} in stock`, 409);
    await tx.update(s.inventory).set({ quantity: sql`${s.inventory.quantity} - ${i.quantity}` }).where(eq(s.inventory.id, inv.id));
    await tx.insert(s.inventory).values({ worldId: w.id, ownerType: i.buyerType, ownerId: i.buyerId, productId: p.id, quantity: i.quantity })
      .onConflictDoUpdate({ target: [s.inventory.ownerType, s.inventory.ownerId, s.inventory.productId], set: { quantity: sql`${s.inventory.quantity} + ${i.quantity}` } });
  }
  const sellerWallet = await walletOf(tx, w.id, "business", seller.id);
  const txId = await postLedger(tx, w, { kind: "purchase", memo: `${i.quantity} x ${p.name}`, entries: [{ walletId: buyerWallet.id, amount: -total }, { walletId: sellerWallet.id, amount: total }] });
  const [pu] = await tx.insert(s.purchases).values({
    worldId: w.id, buyerType: i.buyerType, buyerId: i.buyerId, productId: p.id, sellerBusinessId: seller.id,
    quantity: i.quantity, unitPriceMinor: unit, totalMinor: total, transactionId: txId, simulatedAt: w.simulatedAt,
  }).returning();
  const ev = await emit(tx, w, { type: "purchase.completed", payload: { purchaseId: pu.id, buyerType: i.buyerType, buyerId: i.buyerId, productId: p.id, sellerBusinessId: seller.id, quantity: i.quantity, unitPriceMinor: unit, totalMinor: total, transactionId: txId } });
  if (i.buyerType === "citizen") await remember(tx, w, i.buyerId, { content: `Bought ${i.quantity} x ${p.name} from ${seller.name} for ${total} minor units.`, eventIds: [ev.id] });
  return { purchaseId: pu.id, transactionId: txId, totalMinor: total, unitPriceMinor: unit, eventId: ev.id };
}

// ───────── business lifecycle ─────────
export async function foundBusiness(tx: Tx, w: W, i: { ownerCitizenId: string; key: string; name: string; category: string; startupCapitalMinor: number }) {
  const owner = await requireCitizen(tx, w.id, i.ownerCitizenId);
  if (!Number.isInteger(i.startupCapitalMinor) || i.startupCapitalMinor < 0) throw new AppError("INVALID_AMOUNT", "Startup capital must be a non-negative integer");
  const ownerWallet = await walletOf(tx, w.id, "citizen", owner.id);
  const id = detId(w.slug, `biz:${i.key}:${w.tickNo}:${w.simulatedAt.getTime()}`);
  const [dup] = await tx.select({ id: s.businesses.id }).from(s.businesses).where(and(eq(s.businesses.worldId, w.id), eq(s.businesses.key, i.key)));
  if (dup) throw new AppError("BUSINESS_EXISTS", `Business key '${i.key}' already exists`, 409);
  const [b] = await tx.insert(s.businesses).values({ id, worldId: w.id, key: i.key, name: i.name, category: i.category, ownerCitizenId: owner.id, status: "active", foundedAt: w.simulatedAt }).returning();
  const bw = await ensureWallet(tx, w.id, "business", b.id, `${i.name} operating wallet`);
  await tx.update(s.businesses).set({ walletId: bw.id }).where(eq(s.businesses.id, b.id));
  if (i.startupCapitalMinor > 0)
    await postLedger(tx, w, { kind: "business_capital", memo: `Startup capital for ${i.name}`, entries: [{ walletId: ownerWallet.id, amount: -i.startupCapitalMinor }, { walletId: bw.id, amount: i.startupCapitalMinor }] });
  const ev = await emit(tx, w, { type: "business.founded", payload: { businessId: b.id, name: i.name, category: i.category, ownerCitizenId: owner.id, startupCapitalMinor: i.startupCapitalMinor } });
  await remember(tx, w, owner.id, { content: `Founded business ${i.name}.`, eventIds: [ev.id], importance: 3 });
  return { businessId: b.id, walletId: bw.id, eventId: ev.id };
}
export async function addProduct(tx: Tx, w: W, i: { businessId: string; sku: string; name: string; kind: "good" | "raw_material" | "service"; priceMinor: number; initialStock?: number; actorCitizenId?: string }) {
  const b = await requireBusiness(tx, w.id, i.businessId);
  if (b.status !== "active") throw new AppError("BUSINESS_NOT_ACTIVE", `Business is ${b.status}`, 409);
  if (i.actorCitizenId && i.actorCitizenId !== b.ownerCitizenId) throw new AppError("NOT_OWNER", "Only the owner can list products", 403);
  const [p] = await tx.insert(s.products).values({ worldId: w.id, businessId: b.id, sku: i.sku, name: i.name, kind: i.kind, priceMinor: i.priceMinor }).returning();
  // Initial stock is a declared initialization (documented source of goods); everything else needs purchase/production.
  if ((i.initialStock ?? 0) > 0) await tx.insert(s.inventory).values({ worldId: w.id, ownerType: "business", ownerId: b.id, productId: p.id, quantity: i.initialStock! });
  const ev = await emit(tx, w, { type: "product.listed", payload: { productId: p.id, businessId: b.id, sku: i.sku, priceMinor: i.priceMinor, initialStock: i.initialStock ?? 0, stockSource: "initialization" } });
  return { productId: p.id, eventId: ev.id };
}
export async function setPrice(tx: Tx, w: W, i: { productId: string; priceMinor: number; actorCitizenId?: string }) {
  const [p] = await tx.select().from(s.products).where(and(eq(s.products.id, i.productId), eq(s.products.worldId, w.id))).for("update");
  if (!p) throw new AppError("PRODUCT_NOT_FOUND", "Product not found", 404);
  const b = await requireBusiness(tx, w.id, p.businessId);
  if (i.actorCitizenId && b.ownerCitizenId !== i.actorCitizenId) throw new AppError("NOT_OWNER", "Only the business owner can set prices", 403);
  if (b.status !== "active") throw new AppError("BUSINESS_NOT_ACTIVE", `Business is ${b.status}`, 409);
  if (!Number.isInteger(i.priceMinor) || i.priceMinor < 1) throw new AppError("INVALID_AMOUNT", "Price must be a positive integer");
  await tx.update(s.products).set({ priceMinor: i.priceMinor }).where(eq(s.products.id, p.id));
  const ev = await emit(tx, w, { type: "market.price_changed", payload: { productId: p.id, from: p.priceMinor, to: i.priceMinor, businessId: b.id } });
  return { productId: p.id, eventId: ev.id };
}
export async function payExpense(tx: Tx, w: W, i: { businessId: string; category: string; amountMinor: number }) {
  const b = await requireBusiness(tx, w.id, i.businessId);
  if (b.status === "closed") throw new AppError("BUSINESS_CLOSED", "Business is closed", 409);
  if (!Number.isInteger(i.amountMinor) || i.amountMinor < 1) throw new AppError("INVALID_AMOUNT", "Expense must be a positive integer");
  const bw = await walletOf(tx, w.id, "business", b.id);
  const tr = await treasuryWallet(tx, w.id);
  const txId = await postLedger(tx, w, { kind: "business_expense", memo: i.category, entries: [{ walletId: bw.id, amount: -i.amountMinor }, { walletId: tr.id, amount: i.amountMinor }] });
  await tx.insert(s.businessExpenses).values({ worldId: w.id, businessId: b.id, category: i.category, amountMinor: i.amountMinor, transactionId: txId, simulatedAt: w.simulatedAt });
  const ev = await emit(tx, w, { type: "business.expense_paid", payload: { businessId: b.id, category: i.category, amountMinor: i.amountMinor, transactionId: txId } });
  return { transactionId: txId, eventId: ev.id };
}
export async function closeBusiness(tx: Tx, w: W, i: { businessId: string; reason: string; actorCitizenId?: string }) {
  const b = await requireBusiness(tx, w.id, i.businessId);
  if (i.actorCitizenId && b.ownerCitizenId !== i.actorCitizenId) throw new AppError("NOT_OWNER", "Only the owner can close the business", 403);
  if (b.status === "closed") throw new AppError("BUSINESS_CLOSED", "Already closed", 409);
  const open = await tx.select({ id: s.productionOrders.id }).from(s.productionOrders).where(and(eq(s.productionOrders.businessId, b.id), eq(s.productionOrders.status, "in_progress")));
  if (open.length) throw new AppError("OPEN_PRODUCTION", "Cannot close while production orders are in progress", 409);
  const contracts = await tx.update(s.employmentContracts).set({ status: "terminated", endedAt: w.simulatedAt, endReason: "business_closed" })
    .where(and(eq(s.employmentContracts.employerType, "business"), eq(s.employmentContracts.employerId, b.id), inArray(s.employmentContracts.status, ["active", "on_leave"]))).returning({ id: s.employmentContracts.id });
  await tx.update(s.jobOpenings).set({ status: "closed" }).where(and(eq(s.jobOpenings.employerType, "business"), eq(s.jobOpenings.employerId, b.id), eq(s.jobOpenings.status, "open")));
  await tx.update(s.products).set({ active: false }).where(eq(s.products.businessId, b.id));
  // Liquidation: remaining cash returns to the owner through the ledger.
  const bw = await walletOf(tx, w.id, "business", b.id);
  const [fresh] = await tx.select().from(s.wallets).where(eq(s.wallets.id, bw.id));
  if (fresh.balanceMinor > 0) {
    const ow = await walletOf(tx, w.id, "citizen", b.ownerCitizenId);
    await postLedger(tx, w, { kind: "business_liquidation", memo: `Liquidation of ${b.name}`, entries: [{ walletId: bw.id, amount: -fresh.balanceMinor }, { walletId: ow.id, amount: fresh.balanceMinor }] });
  }
  await tx.update(s.businesses).set({ status: "closed", closedReason: i.reason }).where(eq(s.businesses.id, b.id));
  const ev = await emit(tx, w, { type: "business.closed", payload: { businessId: b.id, reason: i.reason, terminatedContracts: contracts.length, liquidatedMinor: fresh.balanceMinor } });
  return { businessId: b.id, terminatedContracts: contracts.length, eventId: ev.id };
}

// ───────── production ─────────
export async function createRecipe(tx: Tx, w: W, i: { businessId: string; name: string; outputProductId: string; outputQty: number; inputs: { productId: string; qty: number }[]; laborMinutes: number; requiredSkill?: string; minSkillLevel?: number; capacityPerOrder?: number }) {
  const b = await requireBusiness(tx, w.id, i.businessId);
  if (b.status !== "active") throw new AppError("BUSINESS_NOT_ACTIVE", `Business is ${b.status}`, 409);
  const [out] = await tx.select().from(s.products).where(and(eq(s.products.id, i.outputProductId), eq(s.products.businessId, b.id)));
  if (!out) throw new AppError("PRODUCT_NOT_FOUND", "Output product must belong to the business", 404);
  const [r] = await tx.insert(s.productionRecipes).values({ worldId: w.id, businessId: b.id, name: i.name, outputProductId: out.id, outputQty: i.outputQty, inputs: i.inputs, laborMinutes: i.laborMinutes, requiredSkill: i.requiredSkill, minSkillLevel: i.minSkillLevel ?? 0, capacityPerOrder: i.capacityPerOrder ?? 10 }).returning();
  const ev = await emit(tx, w, { type: "production.recipe_created", payload: { recipeId: r.id, businessId: b.id, name: i.name } });
  return { recipeId: r.id, eventId: ev.id };
}
export async function startProduction(tx: Tx, w: W, i: { businessId: string; recipeId: string; runs: number; workerCitizenId?: string }) {
  const b = await requireBusiness(tx, w.id, i.businessId);
  if (b.status !== "active") throw new AppError("BUSINESS_NOT_ACTIVE", `Business is ${b.status}; production blocked`, 409);
  const [r] = await tx.select().from(s.productionRecipes).where(and(eq(s.productionRecipes.id, i.recipeId), eq(s.productionRecipes.businessId, b.id)));
  if (!r) throw new AppError("RECIPE_NOT_FOUND", "Recipe not found for this business", 404);
  if (!Number.isInteger(i.runs) || i.runs < 1 || i.runs > r.capacityPerOrder) throw new AppError("CAPACITY_EXCEEDED", `Runs must be 1..${r.capacityPerOrder}`, 422);
  const worker = i.workerCitizenId ?? b.ownerCitizenId;
  await requireCitizen(tx, w.id, worker);
  if (worker !== b.ownerCitizenId) {
    const [emp] = await tx.select().from(s.employmentContracts).where(and(eq(s.employmentContracts.citizenId, worker), eq(s.employmentContracts.employerType, "business"), eq(s.employmentContracts.employerId, b.id), eq(s.employmentContracts.status, "active")));
    if (!emp) throw new AppError("WORKER_NOT_EMPLOYED", "Worker has no active contract with this business", 422);
  }
  if (r.requiredSkill) {
    const [sk] = await tx.select().from(s.citizenSkills).where(and(eq(s.citizenSkills.citizenId, worker), eq(s.citizenSkills.skill, r.requiredSkill)));
    if ((sk?.level ?? 0) < r.minSkillLevel) throw new AppError("SKILL_TOO_LOW", `Requires ${r.requiredSkill} >= ${r.minSkillLevel}`, 422);
  }
  const needs = (r.inputs as { productId: string; qty: number }[]).map((x) => ({ productId: x.productId, qty: x.qty * i.runs }));
  const consumed: { productId: string; qty: number }[] = [];
  for (const n of [...needs].sort((a, b2) => a.productId.localeCompare(b2.productId))) {
    const [inv] = await tx.select().from(s.inventory).where(and(eq(s.inventory.ownerType, "business"), eq(s.inventory.ownerId, b.id), eq(s.inventory.productId, n.productId))).for("update");
    if (!inv || inv.quantity < n.qty) throw new AppError("INSUFFICIENT_INPUTS", `Need ${n.qty} of input ${n.productId}, have ${inv?.quantity ?? 0}`, 409);
    await tx.update(s.inventory).set({ quantity: sql`${s.inventory.quantity} - ${n.qty}` }).where(eq(s.inventory.id, inv.id));
    consumed.push(n);
  }
  const dueAt = addMinutes(w.simulatedAt, r.laborMinutes * i.runs);
  const [o] = await tx.insert(s.productionOrders).values({ worldId: w.id, businessId: b.id, recipeId: r.id, runs: i.runs, workerCitizenId: worker, inputsConsumed: consumed, startedAt: w.simulatedAt, dueAt }).returning();
  await tx.insert(s.scheduledEvents).values({ worldId: w.id, dueAt, kind: "production.complete", payload: { orderId: o.id }, dedupeKey: `production:${o.id}` });
  const ev = await emit(tx, w, { type: "production.started", payload: { orderId: o.id, businessId: b.id, recipeId: r.id, runs: i.runs, inputsConsumed: consumed, dueAt: dueAt.toISOString() } });
  return { orderId: o.id, dueAt: dueAt.toISOString(), eventId: ev.id };
}
export async function completeProduction(tx: Tx, w: W, orderId: string) {
  const [o] = await tx.select().from(s.productionOrders).where(eq(s.productionOrders.id, orderId)).for("update");
  if (!o || o.status !== "in_progress") return { skipped: true };
  const [r] = await tx.select().from(s.productionRecipes).where(eq(s.productionRecipes.id, o.recipeId));
  const qty = r.outputQty * o.runs;
  await tx.insert(s.inventory).values({ worldId: w.id, ownerType: "business", ownerId: o.businessId, productId: r.outputProductId, quantity: qty })
    .onConflictDoUpdate({ target: [s.inventory.ownerType, s.inventory.ownerId, s.inventory.productId], set: { quantity: sql`${s.inventory.quantity} + ${qty}` } });
  await tx.update(s.productionOrders).set({ status: "completed", completedAt: w.simulatedAt }).where(eq(s.productionOrders.id, o.id));
  const ev = await emit(tx, w, { type: "production.completed", payload: { orderId: o.id, businessId: o.businessId, outputProductId: r.outputProductId, outputQty: qty, inputsConsumed: o.inputsConsumed } });
  if (o.workerCitizenId) await remember(tx, w, o.workerCitizenId, { content: `Completed production order producing ${qty} units.`, eventIds: [ev.id] });
  return { orderId: o.id, outputQty: qty, eventId: ev.id };
}

// ───────── market view (transparent, derived, explainable) ─────────
export async function marketView(worldId: string) {
  const since = (await db.select({ t: s.worlds.simulatedAt }).from(s.worlds).where(eq(s.worlds.id, worldId)))[0]?.t;
  const from = since ? addDays(since, -7) : new Date(0);
  const prods = await db.select({ p: s.products, b: s.businesses }).from(s.products).innerJoin(s.businesses, eq(s.businesses.id, s.products.businessId)).where(and(eq(s.products.worldId, worldId), eq(s.products.active, true)));
  const inv = await db.select().from(s.inventory).where(and(eq(s.inventory.worldId, worldId), eq(s.inventory.ownerType, "business")));
  const dem = await db.select({ productId: s.purchases.productId, q: sql<number>`sum(${s.purchases.quantity})::int` }).from(s.purchases).where(and(eq(s.purchases.worldId, worldId), gte(s.purchases.simulatedAt, from))).groupBy(s.purchases.productId);
  return prods.map(({ p, b }) => {
    const supply = p.kind === "service" ? null : inv.filter((x) => x.productId === p.id && x.ownerId === b.id).reduce((a, x) => a + x.quantity, 0);
    const demand = dem.find((d) => d.productId === p.id)?.q ?? 0;
    let status = "balanced"; let why = `Supply ${supply ?? "n/a"} vs demand ${demand} units sold in the last 7 simulated days.`;
    if (supply !== null && supply === 0) { status = "shortage"; why = `Out of stock; ${demand} units sold in last 7 simulated days.`; }
    else if (supply !== null && demand > 0 && supply < demand) { status = "shortage"; why = `Stock (${supply}) is below recent demand (${demand}).`; }
    else if (supply !== null && supply > Math.max(demand, 1) * 3) { status = "surplus"; why = `Stock (${supply}) exceeds 3x recent demand (${demand}).`; }
    return { productId: p.id, sku: p.sku, name: p.name, kind: p.kind, business: b.name, businessStatus: b.status, priceMinor: p.priceMinor, supply, demand7d: demand, status, explanation: why, priceSetBy: "business owner (price changes are logged as market.price_changed events)" };
  });
}
export { plain };
