import { oauthStart } from "@/lib/tools/oauth-routes";

export const dynamic = "force-dynamic";

/** GET ?provider=google|github|slack|notion[&format=json]: start linking an account with OAuth 2.1 (PKCE). */
export const GET = oauthStart;
