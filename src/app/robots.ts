import type { MetadataRoute } from "next";
import { SITE_URL } from "@/lib/site";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      // General search + crawlers. Nothing is disallowed on purpose: Stake Manager
      // (a wallet tool) is kept out of search results by its own `noindex` meta
      // tag (see stake-manager/page.tsx), and a crawler has to be allowed to
      // fetch the page to see that tag. Disallowing it here instead makes Search
      // Console report "Blocked by robots.txt" and can still leave the bare URL
      // indexed.
      { userAgent: "*", allow: "/" },
      // Explicitly welcome AI / answer-engine crawlers (AEO) so the explorer can
      // be cited. Remove any you'd rather not be ingested by.
      {
        userAgent: [
          "GPTBot",
          "OAI-SearchBot",
          "ChatGPT-User",
          "ClaudeBot",
          "Claude-Web",
          "anthropic-ai",
          "PerplexityBot",
          "Perplexity-User",
          "Google-Extended",
          "Applebot",
          "Applebot-Extended",
          "Bingbot",
          "CCBot",
        ],
        allow: "/",
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
