import { oauthCallback } from "@/lib/tools/oauth-routes";

export const dynamic = "force-dynamic";

/** OAuth 2.1 redirect for linking a salesforce account to c0mpute tools (enabled once its client id and secret are set). */
export const GET = (req: Request) => oauthCallback(req, "salesforce");
