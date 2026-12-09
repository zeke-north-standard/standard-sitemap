import type { ActionFunctionArgs } from "react-router";
import database from "~/db.server";
import { authenticateSitemapWebhook } from "~/services/sitemap-webhook.server";
import { enqueueSitemapRefresh } from "~/services/sitemap-refresh-queue.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop } = await authenticateSitemapWebhook(request, [
    "PRODUCTS_CREATE", "PRODUCTS_UPDATE", "PRODUCTS_DELETE",
    "COLLECTIONS_CREATE", "COLLECTIONS_UPDATE", "COLLECTIONS_DELETE",
  ]);
  try {
    await enqueueSitemapRefresh(database, shop);
    return new Response(null, { status: 200 });
  } catch {
    // Never acknowledge work that was not committed. Shopify can retry safely.
    return new Response(null, { status: 503, headers: { "Retry-After": "30" } });
  }
};
