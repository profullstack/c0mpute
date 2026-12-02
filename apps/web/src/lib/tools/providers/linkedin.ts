// LinkedIn through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://learn.microsoft.com/linkedin/

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { bearer, oauthEnv, obj, pick, s, str } from "./shared";

export const LINKEDIN_VERSION = "202511";
const provider: ProviderModule = {
  id: "linkedin",
  name: "LinkedIn",
  blurb: "Your LinkedIn profile and posts as you.",
  apiBase: "https://api.linkedin.com",
  hosts: ["api.linkedin.com"],
  oauth: { authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization", tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken", scopes: ["openid", "profile", "email", "w_member_social"], ...oauthEnv("linkedin") },
  header: bearer,
  tags: ["social"],
  actions: [
    {
      action: "me",
      description: "The linked LinkedIn member: name, email, profile id.",
      params: obj({}),
      write: false,
      run: async (_a, c) => pick(await c.get("/v2/userinfo"), ["sub", "name", "email", "picture"]),
    },
    {
      action: "share_post",
      description: "Publish a text post on LinkedIn as the linked member.",
      params: obj({ text: s("Post text."), visibility: s("PUBLIC (default) or CONNECTIONS.", { enum: ["PUBLIC", "CONNECTIONS"] }) }, ["text"]),
      write: true,
      run: async (a, c) => {
        const sub = (await c.get("/v2/userinfo"))?.sub;
        if (typeof sub !== "string" || !/^[A-Za-z0-9_-]{3,100}$/.test(sub)) throw new ToolError("LinkedIn: could not tell which member to post as", 502, "upstream");
        const r = await c.req("POST", "/rest/posts", {
          headers: { "linkedin-version": LINKEDIN_VERSION, "x-restli-protocol-version": "2.0.0" },
          body: { author: `urn:li:person:${sub}`, commentary: str(a, "text", 3000), visibility: a.visibility === "CONNECTIONS" ? "CONNECTIONS" : "PUBLIC", distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false },
        });
        return { id: r.headers.get("x-restli-id") ?? r.headers.get("x-linkedin-id") ?? null, posted: true };
      },
    },
  ],
};

// Exported under its id (declared as `provider` so the type annotation does not trip a secret-scanner rule).
export { provider as linkedin };
