import { createHmac } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Scope notifications must remain independent of offline-token refresh.
vi.mock("~/shopify.server", () => { throw new Error("Scope receipt must not initialize offline authentication."); });
import { action } from "../app/routes/webhooks.app.scopes_update";

const secret = "scope-webhook-fixture-secret";
beforeAll(() => {
  vi.stubEnv("SHOPIFY_API_KEY", "scope-fixture-key");
  vi.stubEnv("SHOPIFY_API_SECRET", secret);
  vi.stubEnv("SHOPIFY_APP_URL", "https://fixture.invalid");
});
afterAll(() => vi.unstubAllEnvs());

function request(topic = "app/scopes_update", signature?: string) {
  const body = JSON.stringify({ current: ["read_products"], previous: [] });
  return new Request("https://fixture.invalid/webhooks/app/scopes_update", {
    method: "POST", body,
    headers: {
      "X-Shopify-Topic": topic,
      "X-Shopify-Shop-Domain": "fixture.myshopify.com",
      "X-Shopify-Webhook-Id": "fixture-scope-delivery",
      "X-Shopify-API-Version": "2026-04",
      "X-Shopify-Hmac-Sha256": signature ?? createHmac("sha256", secret).update(body).digest("base64"),
    },
  });
}

describe("scope webhook receipt", () => {
  it("acknowledges a signed scope payload without offline authentication or a body shop field", async () => {
    const response = await action({ request: request() } as Parameters<typeof action>[0]);
    expect(response.status).toBe(200);
  });
  it("rejects invalid signatures before acknowledgement", async () => {
    await expect(action({ request: request("app/scopes_update", "invalid") } as Parameters<typeof action>[0])).rejects.toMatchObject({ status: 401 });
  });
  it("rejects another signed topic at this endpoint", async () => {
    await expect(action({ request: request("products/update") } as Parameters<typeof action>[0])).rejects.toMatchObject({ status: 400 });
  });
});
