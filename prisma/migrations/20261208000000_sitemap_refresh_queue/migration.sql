CREATE TABLE "SitemapRefreshJob" (
    "shop" TEXT NOT NULL,
    "requestedVersion" INTEGER NOT NULL DEFAULT 1,
    "leaseToken" TEXT,
    "leaseUntil" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SitemapRefreshJob_pkey" PRIMARY KEY ("shop")
);
CREATE INDEX "SitemapRefreshJob_nextAttemptAt_leaseUntil_idx" ON "SitemapRefreshJob"("nextAttemptAt", "leaseUntil");
ALTER TABLE "SitemapRefreshJob" ADD CONSTRAINT "SitemapRefreshJob_shop_fkey"
FOREIGN KEY ("shop") REFERENCES "SitemapShop"("shop") ON DELETE CASCADE ON UPDATE CASCADE;
