import { randomUUID, timingSafeEqual } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { parseSitemapConfig } from "../models/sitemap.config";
import { syncSitemapForShop } from "../models/sitemap.sync.server";
import type { GraphqlClient } from "../models/shopify-graphql.server";
import { withShopOperationLock } from "./shop-lifecycle.server";

export const REFRESH_JOB_LEASE_MS = 120_000;
export const REFRESH_RUN_BUDGET_MS = 70_000;
export const REFRESH_JOB_BUDGET_MS = 45_000;
export const REFRESH_RUN_MAX_SHOPS = 10;
const SHOP_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

export function isAuthorizedRefreshCron(request: Request) {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");
  if (!secret || secret.length < 32 || !authorization) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(authorization);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function isProductionRefreshCron() {
  return process.env.VERCEL === "1" && process.env.VERCEL_ENV === "production";
}

/** No Shopify request or offline-token refresh belongs in this transaction.
 * The FK cascades with uninstall cleanup; publication's network work never
 * blocks receipt on AppOperationLock. Newer events increment the same row. */
export async function enqueueSitemapRefresh(database: PrismaClient, shop: string, now = new Date()) {
  if (!SHOP_PATTERN.test(shop)) throw new Error("Invalid sitemap shop.");
  const deadline = Date.now() + 2000;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 100) throw new Error("Sitemap refresh could not be queued.");
    try {
      return await database.$transaction(async (tx) => {
        const session = await tx.session.findUnique({ where: { id: `offline_${shop}` }, select: { accessToken: true } });
        const sitemap = await tx.sitemapShop.findUnique({ where: { shop }, select: { shop: true } });
        if (!session?.accessToken || !sitemap) return "ignored" as const;
        await tx.sitemapRefreshJob.upsert({
          where: { shop }, create: { shop, nextAttemptAt: now },
          update: { requestedVersion: { increment: 1 }, nextAttemptAt: now },
        });
        return "queued" as const;
      }, { isolationLevel: "Serializable", maxWait: Math.min(300, remaining), timeout: remaining });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (!["P2034", "P2002", "P2003"].includes(code) || attempt === 1) throw error;
    }
  }
  throw new Error("Sitemap refresh could not be queued.");
}

type WorkerAdmin = {
  graphql(query: string, options?: { variables?: Record<string, unknown>; tries?: number; signal?: AbortSignal }): Promise<Response>;
};
export type RefreshWorkerDependencies = {
  getOfflineAdmin: (shop: string) => Promise<{
    session: { shop: string; isOnline: boolean; accessToken?: string };
    admin: WorkerAdmin;
  }>;
  sync: typeof syncSitemapForShop;
  now: () => number;
  createLeaseToken: () => string;
};
type Claim = { shop: string; version: number; leaseToken: string; configJson: string };
class SupersededRefresh extends Error {}

async function claimRefresh(database: PrismaClient, shop: string, dependencies: RefreshWorkerDependencies): Promise<Claim | null> {
  return withShopOperationLock(database, shop, async (tx) => {
    const now = dependencies.now();
    const job = await tx.sitemapRefreshJob.findUnique({ where: { shop } });
    if (!job || job.nextAttemptAt.getTime() > now || (job.leaseUntil && job.leaseUntil.getTime() > now)) return null;
    const [session, sitemap] = await Promise.all([
      tx.session.findUnique({ where: { id: `offline_${shop}` }, select: { accessToken: true } }),
      tx.sitemapShop.findUnique({ where: { shop }, select: { configJson: true } }),
    ]);
    if (!session?.accessToken || !sitemap) {
      await tx.sitemapRefreshJob.deleteMany({ where: { shop } });
      return null;
    }
    const leaseToken = dependencies.createLeaseToken();
    await tx.sitemapRefreshJob.update({ where: { shop }, data: {
      leaseToken, leaseUntil: new Date(now + REFRESH_JOB_LEASE_MS),
    } });
    return { shop, version: job.requestedVersion, leaseToken, configJson: sitemap.configJson };
  });
}

async function releaseRefresh(database: PrismaClient, claim: Claim, dependencies: RefreshWorkerDependencies, superseded: boolean) {
  await withShopOperationLock(database, claim.shop, async (tx) => {
    const job = await tx.sitemapRefreshJob.findUnique({ where: { shop: claim.shop } });
    if (!job || job.leaseToken !== claim.leaseToken) return;
    const attempts = superseded ? job.attempts : job.attempts + 1;
    const delay = superseded ? 0 : Math.min(3_600_000, 30_000 * 2 ** Math.min(attempts, 7));
    await tx.sitemapRefreshJob.update({ where: { shop: claim.shop }, data: {
      leaseToken: null, leaseUntil: null, attempts,
      nextAttemptAt: new Date(dependencies.now() + delay),
      lastError: superseded ? "REFRESH_SUPERSEDED" : "SHOPIFY_REFRESH_FAILED",
    } });
  });
}

async function publishRefresh(
  database: PrismaClient, claim: Claim, token: string, dependencies: RefreshWorkerDependencies,
  signal: AbortSignal, publish: (transaction?: Prisma.TransactionClient) => Promise<void>,
) {
  await withShopOperationLock(database, claim.shop, async (tx) => {
    const [job, session, sitemap] = await Promise.all([
      tx.sitemapRefreshJob.findUnique({ where: { shop: claim.shop } }),
      tx.session.findUnique({ where: { id: `offline_${claim.shop}` }, select: { accessToken: true } }),
      tx.sitemapShop.findUnique({ where: { shop: claim.shop }, select: { configJson: true } }),
    ]);
    if (signal.aborted || !job || job.leaseToken !== claim.leaseToken ||
        !job.leaseUntil || job.leaseUntil.getTime() <= dependencies.now() ||
        session?.accessToken !== token || sitemap?.configJson !== claim.configJson) {
      throw new SupersededRefresh();
    }
    // Publication and snapshot persistence share this transaction. Cleanup cannot
    // delete the install halfway through and an old job cannot recreate its rows.
    await publish(tx);
    // Compare-and-delete also protects a receipt committing DURING publication,
    // beyond the version observed at the start of this transaction.
    const finished = await tx.sitemapRefreshJob.deleteMany({ where: {
      shop: claim.shop, leaseToken: claim.leaseToken, requestedVersion: claim.version,
    } });
    if (!finished.count) {
      await tx.sitemapRefreshJob.updateMany({ where: { shop: claim.shop, leaseToken: claim.leaseToken }, data: {
        leaseToken: null, leaseUntil: null, attempts: 0, lastError: null,
        nextAttemptAt: new Date(dependencies.now()),
      } });
    }
  }, { timeoutMs: 10_000 });
}

function defaultDependencies(): RefreshWorkerDependencies {
  return {
    // Refresh stays in the scheduled worker. The official SDK lacks a refresh
    // AbortSignal parameter; the route's 90s hard cap is below the120s lease.
    getOfflineAdmin: async (shop) => {
      const { unauthenticated } = await import("../shopify.server");
      return unauthenticated.admin(shop);
    },
    sync: syncSitemapForShop, now: Date.now, createLeaseToken: randomUUID,
  };
}

export async function runSitemapRefreshQueue(database: PrismaClient, dependencies = defaultDependencies()) {
  const result = { processed: 0, failed: 0, skipped: 0 };
  const started = dependencies.now();
  const due = await database.sitemapRefreshJob.findMany({
    where: { nextAttemptAt: { lte: new Date(started) }, OR: [{ leaseUntil: null }, { leaseUntil: { lte: new Date(started) } }] },
    orderBy: [{ nextAttemptAt: "asc" }, { shop: "asc" }], take: REFRESH_RUN_MAX_SHOPS,
    select: { shop: true },
  });
  for (const { shop } of due) {
    if (dependencies.now() - started > REFRESH_RUN_BUDGET_MS - 10_000) break;
    if (!SHOP_PATTERN.test(shop)) { result.failed++; continue; }
    const claim = await claimRefresh(database, shop, dependencies);
    if (!claim) { result.skipped++; continue; }
    const remaining = Math.max(1, REFRESH_RUN_BUDGET_MS - (dependencies.now() - started));
    const signal = AbortSignal.timeout(Math.min(REFRESH_JOB_BUDGET_MS, remaining));
    try {
      const context = await dependencies.getOfflineAdmin(shop);
      const token = context.session.accessToken;
      if (context.session.shop !== shop || context.session.isOnline || !token || signal.aborted) throw new Error();
      const admin: GraphqlClient = {
        graphql: (query, options) => context.admin.graphql(query, { ...options, tries: 1, signal }),
      };
      await dependencies.sync({
        shop, admin, config: parseSitemapConfig(JSON.parse(claim.configJson)),
        withPublication: (publish) => publishRefresh(database, claim, token, dependencies, signal, publish),
      });
      result.processed++;
    } catch (error) {
      const superseded = error instanceof SupersededRefresh;
      await releaseRefresh(database, claim, dependencies, superseded);
      if (superseded) result.skipped++;
      else result.failed++;
    }
  }
  return result;
}
