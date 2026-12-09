import type { ActionFunctionArgs } from "react-router";
import { authenticateSitemapWebhook } from "~/services/sitemap-webhook.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticateSitemapWebhook(request, ["APP_SCOPES_UPDATE"]);
  console.log(`Received ${topic} webhook for ${shop}`);
  return new Response();
};
