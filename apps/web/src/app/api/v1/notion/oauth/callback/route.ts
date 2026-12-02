import { oauthCallback } from "@/lib/tools/oauth-routes";

export const dynamic = "force-dynamic";

/** OAuth 2.1 redirect for linking a notion account to c0mpute tools. */
export const GET = (req: Request) => oauthCallback(req, "notion");
