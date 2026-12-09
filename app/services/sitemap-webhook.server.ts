import { WebhookValidationErrorReason } from "@shopify/shopify-api";
import { getLifecycleApi } from "./cleanup-webhook.server";

const SHOP_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

// Content/scope payloads do not contain the signed shop-domain fields required
// by destructive cleanup. Receipt validates HMAC without loading offline tokens.
export async function authenticateSitemapWebhook(request: Request, allowedTopics: readonly string[]) {
  if (request.method !== "POST") throw new Response(null, { status: 405 });
  const rawBody = await request.text();
  const result = await getLifecycleApi().webhooks.validate({ rawBody, rawRequest: request });
  if (!result.valid) throw new Response(null, {
    status: result.reason === WebhookValidationErrorReason.InvalidHmac ? 401 : 400,
  });
  if (!allowedTopics.includes(result.topic) || !SHOP_PATTERN.test(result.domain)) {
    throw new Response(null, { status: 400 });
  }
  try {
    const payload: unknown = JSON.parse(rawBody);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
  } catch { throw new Response(null, { status: 400 }); }
  return { shop: result.domain, topic: result.topic };
}
