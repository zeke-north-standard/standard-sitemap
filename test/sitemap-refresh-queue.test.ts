import { createHmac } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import { DEFAULT_SITEMAP_CONFIG } from "../app/models/sitemap.config";

const mock = vi.hoisted(() => ({ database: {} as Record<string, unknown>, manualSync: vi.fn() }));
vi.mock("../app/db.server", () => ({ default: mock.database }));
vi.mock("../app/models/sitemap.sync.server", () => ({ syncSitemapForShop: mock.manualSync }));
vi.mock("../app/services/shop-lifecycle.server", () => ({
  withShopOperationLock: async (database: unknown, _shop: string, work: (tx: unknown) => unknown) => work(database),
}));

import { enqueueSitemapRefresh, runSitemapRefreshQueue, isAuthorizedRefreshCron, isProductionRefreshCron, type RefreshWorkerDependencies } from "../app/services/sitemap-refresh-queue.server";
import { authenticateSitemapWebhook } from "../app/services/sitemap-webhook.server";
import { action } from "../app/routes/webhooks.sitemap.changed";
import { loader as cronLoader } from "../app/routes/internal.sitemap-refresh";

const SHOP = "queue-fixture.myshopify.com";
const SECRET = "fixture-webhook-secret";
const CRON = "fixture-cron-secret-at-least-32-characters";
type Job = { shop: string; requestedVersion: number; leaseToken: string | null; leaseUntil: Date | null; nextAttemptAt: Date; attempts: number; lastError: string | null };
function fixture() {
  const jobs = new Map<string, Job>();
  const sessions = new Map([[`offline_${SHOP}`, { accessToken: "current-token" }]]);
  const configs = new Map([[SHOP, JSON.stringify(DEFAULT_SITEMAP_CONFIG)]]);
  const matches = (job: Job, where: Record<string, unknown>) => Object.entries(where).every(([key, value]) => job[key as keyof Job] === value);
  const database = {
    session: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => sessions.get(where.id) ?? null) },
    sitemapShop: { findUnique: vi.fn(async ({ where }: { where: { shop: string } }) => configs.has(where.shop) ? { shop: where.shop, configJson: configs.get(where.shop) } : null) },
    sitemapRefreshJob: {
      findUnique: vi.fn(async ({ where }: { where: { shop: string } }) => jobs.has(where.shop) ? structuredClone(jobs.get(where.shop)) : null),
      upsert: vi.fn(async ({ where, create, update }) => {
        let job = jobs.get(where.shop);
        if (!job) { job = { ...create, requestedVersion: 1, leaseToken: null, leaseUntil: null, attempts: 0, lastError: null }; jobs.set(where.shop, job!); }
        else { job.requestedVersion++; job.nextAttemptAt = update.nextAttemptAt; }
        return structuredClone(job);
      }),
      update: vi.fn(async ({ where, data }) => { const job = jobs.get(where.shop); if (!job) throw new Error("Missing fixture job"); Object.assign(job, data); return structuredClone(job); }),
      updateMany: vi.fn(async ({ where, data }) => { let count = 0; for (const job of jobs.values()) if (matches(job, where)) { Object.assign(job, data); count++; } return { count }; }),
      deleteMany: vi.fn(async ({ where }) => { let count = 0; for (const job of jobs.values()) if (matches(job, where)) { jobs.delete(job.shop); count++; } return { count }; }),
      findMany: vi.fn(async ({ where, take }) => [...jobs.values()].filter(job => job.nextAttemptAt <= where.nextAttemptAt.lte && (!job.leaseUntil || job.leaseUntil <= where.OR[1].leaseUntil.lte)).slice(0, take).map(({ shop }) => ({ shop }))),
    },
    $transaction: vi.fn(async (work: (tx: unknown) => unknown) => work(database)),
  };
  let now = 1_000_000;
  let published = 0;
  let leaseSequence = 0;
  const upstream = vi.fn(async () => Response.json({ data: {} }));
  const dependencies: RefreshWorkerDependencies = {
    getOfflineAdmin: vi.fn(async (shop) => ({ session: { shop, isOnline: false, accessToken: sessions.get(`offline_${shop}`)?.accessToken }, admin: { graphql: upstream } })),
    sync: vi.fn(async ({ admin, withPublication }) => {
      await admin.graphql("fixture-operation");
      await withPublication!(async (transaction?: Prisma.TransactionClient) => { expect(transaction).toBe(database); published++; });
      return {} as never;
    }),
    now: () => now, createLeaseToken: () => `lease-${++leaseSequence}`,
  };
  const db = database as unknown as PrismaClient;
  return { db, database, jobs, sessions, configs, dependencies, upstream, now: () => now, setNow: (value: number) => { now = value; }, published: () => published };
}
function signed(topic = "products/update", body = '{"id":123}', domain = SHOP) {
  return new Request("https://fixture.invalid/webhooks/sitemap/changed", { method: "POST", body, headers: {
    "X-Shopify-Hmac-Sha256": createHmac("sha256", SECRET).update(body).digest("base64"),
    "X-Shopify-Topic": topic, "X-Shopify-Shop-Domain": domain,
    "X-Shopify-API-Version": "2026-04", "X-Shopify-Webhook-Id": "fixture-id",
  } });
}

describe("durable sitemap refresh receipt", () => {
  beforeAll(() => { vi.stubEnv("SHOPIFY_API_KEY", "fixture-key"); vi.stubEnv("SHOPIFY_API_SECRET", SECRET); vi.stubEnv("SHOPIFY_APP_URL", "https://fixture.invalid"); });
  afterAll(() => vi.unstubAllEnvs());
  beforeEach(() => { vi.clearAllMocks(); });
  it("acknowledges a valid product payload only after committing coalesced work, without generating", async () => {
    const f = fixture(); Object.assign(mock.database, f.database);
    expect((await action({ request: signed() } as never)).status).toBe(200);
    expect(f.jobs.get(SHOP)?.requestedVersion).toBe(1);
    expect(mock.manualSync).not.toHaveBeenCalled();
    expect(f.database.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: expect.any(Number), isolationLevel: "Serializable" }));
  });
  it("returns a retry response when persistence fails", async () => {
    const f = fixture(); Object.assign(mock.database, f.database); f.database.$transaction.mockRejectedValue(new Error("fixture unavailable"));
    expect((await action({ request: signed() } as never)).status).toBe(503);
    expect(f.jobs.size).toBe(0);
  });
  it("coalesces repeated receipts into one row while preserving every requested generation", async () => {
    const f = fixture();
    for (let index = 0; index < 8; index++) await enqueueSitemapRefresh(f.db, SHOP, new Date(f.now()));
    expect(f.jobs.size).toBe(1); expect(f.jobs.get(SHOP)?.requestedVersion).toBe(8);
  });
  it("ignores uninstalled and never-initialized stores without creating a sitemap", async () => {
    const f = fixture(); f.sessions.clear();
    expect(await enqueueSitemapRefresh(f.db, SHOP)).toBe("ignored");
    f.sessions.set(`offline_${SHOP}`, { accessToken: "token" }); f.configs.clear();
    expect(await enqueueSitemapRefresh(f.db, SHOP)).toBe("ignored"); expect(f.jobs.size).toBe(0);
  });
  it("retries serialization conflicts with a decreasing shared receipt deadline", async () => {
    const f = fixture(); const original = f.database.$transaction.getMockImplementation()!;
    f.database.$transaction.mockRejectedValueOnce({ code: "P2034" }).mockImplementation(original);
    expect(await enqueueSitemapRefresh(f.db, SHOP)).toBe("queued");
    const calls = f.database.$transaction.mock.calls as unknown as Array<[unknown, { timeout: number }]>;
    expect(calls).toHaveLength(2); expect(calls[1][1].timeout).toBeLessThanOrEqual(calls[0][1].timeout);
  });
  it.each(["app/uninstalled", "orders/create"])("rejects unexpected %s topics", async topic => {
    await expect(authenticateSitemapWebhook(signed(topic), ["PRODUCTS_UPDATE"])).rejects.toMatchObject({ status: 400 });
  });
  it("verifies signatures and canonical shop domains before any queue access", async () => {
    const request = signed(); request.headers.set("X-Shopify-Hmac-Sha256", "bad");
    await expect(authenticateSitemapWebhook(request, ["PRODUCTS_UPDATE"])).rejects.toMatchObject({ status: 401 });
    await expect(authenticateSitemapWebhook(signed("products/update", "{}", "evil.example"), ["PRODUCTS_UPDATE"])).rejects.toMatchObject({ status: 400 });
  });
  it.each(["{", "null", "[]"])("rejects malformed signed JSON %s", async body => {
    await expect(authenticateSitemapWebhook(signed("products/update", body), ["PRODUCTS_UPDATE"])).rejects.toMatchObject({ status: 400 });
  });
  it("supports scope-update HMAC validation without requiring body shop fields", async () => {
    expect(await authenticateSitemapWebhook(signed("app/scopes_update", '{"current":[]}'), ["APP_SCOPES_UPDATE"])).toMatchObject({ shop: SHOP, topic: "APP_SCOPES_UPDATE" });
  });
});

describe("leased refresh processing", () => {
  async function pending() { const f = fixture(); await enqueueSitemapRefresh(f.db, SHOP, new Date(f.now())); return f; }
  it("publishes through the fenced transaction and removes completed work", async () => {
    const f = await pending(); expect(await runSitemapRefreshQueue(f.db, f.dependencies)).toEqual({ processed: 1, failed: 0, skipped: 0 });
    expect(f.published()).toBe(1); expect(f.jobs.size).toBe(0);
    expect(f.upstream).toHaveBeenCalledWith("fixture-operation", expect.objectContaining({ tries: 1, signal: expect.any(AbortSignal) }));
  });
  it("retains a newer receipt arriving during content fetch", async () => {
    const f = await pending(); const sync = f.dependencies.sync;
    f.dependencies.sync = async input => { await enqueueSitemapRefresh(f.db, SHOP, new Date(f.now())); return sync(input); };
    await runSitemapRefreshQueue(f.db, f.dependencies);
    expect(f.published()).toBe(1); expect(f.jobs.get(SHOP)).toMatchObject({ requestedVersion: 2, leaseToken: null });
    f.dependencies.sync = sync; await runSitemapRefreshQueue(f.db, f.dependencies); expect(f.jobs.size).toBe(0);
  });
  it("retains a newer receipt committed during publication", async () => {
    const f = await pending();
    f.dependencies.sync = async ({ withPublication }) => { await withPublication!(async () => { await enqueueSitemapRefresh(f.db, SHOP, new Date(f.now())); }); return {} as never; };
    await runSitemapRefreshQueue(f.db, f.dependencies);
    expect(f.jobs.get(SHOP)).toMatchObject({ requestedVersion: 2, leaseToken: null });
  });
  it("persists bounded failure backoff and preserves the prior sitemap", async () => {
    const f = await pending(); f.dependencies.sync = vi.fn().mockRejectedValue(new Error("upstream private details"));
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).failed).toBe(1);
    expect(f.jobs.get(SHOP)).toMatchObject({ attempts: 1, leaseToken: null, lastError: "SHOPIFY_REFRESH_FAILED", nextAttemptAt: new Date(f.now() + 60_000) });
    expect(f.published()).toBe(0); expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(0);
  });
  it.each(["uninstall", "config", "token", "lease"])("fences %s changes before any publication", async change => {
    const f = await pending();
    f.dependencies.sync = async ({ withPublication }) => {
      if (change === "uninstall") { f.jobs.clear(); f.sessions.clear(); f.configs.clear(); }
      if (change === "config") f.configs.set(SHOP, '{"changed":true}');
      if (change === "token") f.sessions.set(`offline_${SHOP}`, { accessToken: "new-install-token" });
      if (change === "lease") f.jobs.get(SHOP)!.leaseToken = "another-worker";
      await withPublication!(async () => { throw new Error("Must not publish"); }); return {} as never;
    };
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).skipped).toBe(1);
    expect(f.published()).toBe(0); if (change === "uninstall") expect(f.jobs.size).toBe(0);
    if (change === "lease") expect(f.jobs.get(SHOP)?.leaseToken).toBe("another-worker");
  });
  it("allows the worker's own SDK refresh to establish the fenced token", async () => {
    const f = await pending(); f.dependencies.getOfflineAdmin = async shop => {
      f.sessions.set(`offline_${shop}`, { accessToken: "refreshed-token" });
      return { session: { shop, isOnline: false, accessToken: "refreshed-token" }, admin: { graphql: f.upstream } };
    };
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(1);
  });
  it("skips another invocation while a durable lease is held", async () => {
    const f = await pending(); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }); const ready = new Promise<void>(resolve => { entered = resolve; });
    const getAdmin = f.dependencies.getOfflineAdmin; f.dependencies.getOfflineAdmin = async shop => { entered(); await gate; return getAdmin(shop); };
    const first = runSitemapRefreshQueue(f.db, f.dependencies); await ready;
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(0);
    release(); expect((await first).processed).toBe(1); expect(f.published()).toBe(1);
  });
  it("recovers an expired lease after a worker termination", async () => {
    const f = await pending(); Object.assign(f.jobs.get(SHOP)!, { leaseToken: "dead-worker", leaseUntil: new Date(f.now() - 1) });
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(1);
  });
  it("drops orphan work without recreating an installation", async () => {
    const f = await pending(); f.sessions.clear();
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).skipped).toBe(1); expect(f.jobs.size).toBe(0);
    expect(f.dependencies.getOfflineAdmin).not.toHaveBeenCalled();
  });
  it("shrinks a later job's abort deadline to the remaining run budget", async () => {
    const f = await pending(); const second = "second-fixture.myshopify.com";
    f.sessions.set(`offline_${second}`, { accessToken: "second-token" }); f.configs.set(second, JSON.stringify(DEFAULT_SITEMAP_CONFIG));
    await enqueueSitemapRefresh(f.db, second, new Date(f.now()));
    const start = f.now(), original = f.dependencies.sync; let completed = 0;
    f.dependencies.sync = async input => { const result = await original(input); if (++completed === 1) f.setNow(start + 55_000); return result; };
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try { expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(2); expect(timeout.mock.calls.map(([milliseconds]) => milliseconds)).toEqual([45_000, 15_000]); }
    finally { timeout.mockRestore(); }
  });
  it("stops starting work before the run budget is exhausted", async () => {
    const f = await pending(); const second = "second-fixture.myshopify.com";
    f.sessions.set(`offline_${second}`, { accessToken: "second-token" }); f.configs.set(second, JSON.stringify(DEFAULT_SITEMAP_CONFIG));
    await enqueueSitemapRefresh(f.db, second, new Date(f.now())); const start = f.now(), original = f.dependencies.sync;
    f.dependencies.sync = async input => { const result = await original(input); f.setNow(start + 65_000); return result; };
    expect((await runSitemapRefreshQueue(f.db, f.dependencies)).processed).toBe(1); expect(f.jobs.has(second)).toBe(true);
  });
});

describe("scheduled refresh authorization", () => {
  afterAll(() => vi.unstubAllEnvs());
  it("requires the exact configured bearer secret and production environment", () => {
    vi.stubEnv("CRON_SECRET", CRON); vi.stubEnv("VERCEL", "1"); vi.stubEnv("VERCEL_ENV", "production");
    expect(isAuthorizedRefreshCron(new Request("https://fixture.invalid/internal/sitemap-refresh"))).toBe(false);
    expect(isAuthorizedRefreshCron(new Request("https://fixture.invalid", { headers: { authorization: `Bearer ${CRON}` } }))).toBe(true);
    expect(isProductionRefreshCron()).toBe(true); vi.stubEnv("VERCEL_ENV", "preview"); expect(isProductionRefreshCron()).toBe(false);
    vi.stubEnv("CRON_SECRET", "short"); expect(isAuthorizedRefreshCron(new Request("https://fixture.invalid", { headers: { authorization: "Bearer short" } }))).toBe(false);
  });
  it("rejects unauthorized and preview requests before touching queue storage", async () => {
    const f = fixture(); Object.assign(mock.database, f.database); vi.stubEnv("CRON_SECRET", CRON); vi.stubEnv("VERCEL", "1"); vi.stubEnv("VERCEL_ENV", "production");
    expect((await cronLoader({ request: new Request("https://fixture.invalid/internal/sitemap-refresh") } as never)).status).toBe(401);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect((await cronLoader({ request: new Request("https://fixture.invalid/internal/sitemap-refresh", { headers: { authorization: `Bearer ${CRON}` } }) } as never)).status).toBe(503);
    expect(f.database.sitemapRefreshJob.findMany).not.toHaveBeenCalled();
  });
  it("runs an authorized empty production queue without opening any Shopify context", async () => {
    const f = fixture(); Object.assign(mock.database, f.database); vi.stubEnv("CRON_SECRET", CRON); vi.stubEnv("VERCEL", "1"); vi.stubEnv("VERCEL_ENV", "production");
    const result = await cronLoader({ request: new Request("https://fixture.invalid/internal/sitemap-refresh", { headers: { authorization: `Bearer ${CRON}` } }) } as never);
    expect(result.status).toBe(200); expect(await result.json()).toEqual({ processed: 0, failed: 0, skipped: 0 });
  });
});
