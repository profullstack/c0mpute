// X through an OAuth sign-in only: listed, with its tools, but "coming soon"
// until its client id and secret are configured (no client app is registered yet).
// API: https://docs.x.com/x-api/introduction

import type { ProviderModule } from "./types";
import { arr, bearer, num, oauthEnv, obj, optStr, pick, s, str } from "./shared";

export const x: ProviderModule = {
  id: "x",
  name: "X",
  blurb: "Search recent posts and post as the linked X account.",
  apiBase: "https://api.x.com/2",
  hosts: ["api.x.com"],
  oauth: { authorizeUrl: "https://x.com/i/oauth2/authorize", tokenUrl: "https://api.x.com/2/oauth2/token", scopes: ["tweet.read", "tweet.write", "users.read", "offline.access"], tokenAuth: "basic", ...oauthEnv("x") },
  header: bearer,
  tags: ["social"],
  actions: [
    {
      action: "me",
      description: "The linked X account: id, username, name.",
      params: obj({}),
      write: false,
      run: async (_a, c) => pick((await c.get("/users/me"))?.data, ["id", "username", "name"]),
    },
    {
      action: "search_recent",
      description: "Search X posts from the last 7 days.",
      params: obj({ query: s("X search query, e.g. `c0mpute -is:retweet lang:en`."), max_results: i10() }, ["query"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/tweets/search/recent", { query: str(a, "query", 512), max_results: num(a, "max_results", 10, 10, 100), "tweet.fields": "created_at,author_id,public_metrics" });
        return arr(d?.data).map((t) => pick(t, ["id", "text", "author_id", "created_at", "public_metrics"]));
      },
    },
    {
      action: "post",
      description: "Post on X as the linked account (optionally as a reply).",
      params: obj({ text: s("Post text (up to 280 characters on standard accounts)."), reply_to: s("Reply to this post id.") }, ["text"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { text: str(a, "text", 4000) };
        const r = optStr(a, "reply_to", 30);
        if (r && /^\d{1,25}$/.test(r)) body.reply = { in_reply_to_tweet_id: r };
        return pick((await c.post("/tweets", body))?.data, ["id", "text"]);
      },
    },
  ],
};
function i10() {
  return { type: "integer", minimum: 10, maximum: 100, description: "How many (10-100, default 10)." };
}
