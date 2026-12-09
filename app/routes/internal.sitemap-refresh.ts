import type { LoaderFunctionArgs } from "react-router";
import { isAuthorizedRefreshCron, isProductionRefreshCron, runSitemapRefreshQueue } from "../services/sitemap-refresh-queue.server";

// Longer work is performed only here; never in Shopify's webhook delivery.
export const config = { runtime: "nodejs", maxDuration: 90 };

export async function loader({ request }: LoaderFunctionArgs) {
  const headers = { "Cache-Control": "private, no-store" };
  if (!isAuthorizedRefreshCron(request)) return new Response("Unauthorized", { status: 401, headers });
  if (!isProductionRefreshCron()) return Response.json({ status: "disabled" }, { status: 503, headers });
  try {
    const { default: database } = await import("../db.server");
    const result = await runSitemapRefreshQueue(database);
    return Response.json(result, { status: result.failed ? 503 : 200, headers });
  } catch {
    return Response.json({ status: "failed" }, { status: 503, headers });
  }
}
