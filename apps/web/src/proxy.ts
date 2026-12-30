import { gate } from "@/lib/crawl-gateway";
import { NextResponse, type NextRequest } from "next/server";
import { MCP_PATH, MCP_PATH_HEADER, isMcpClient } from "@/lib/chat/mcp-path";
import { REF_COOKIE, REF_COOKIE_OPTIONS, refFromUrl } from "@/lib/referral-cookie";

export async function proxy(request: NextRequest) {
  // Crawl gateway first: AI training crawlers get 402 Payment Required (or the
  // sales page at /crawl) unless they present a paid pass. People, Googlebot
  // and retrieval crawlers fall through to everything below.
  const answer = await gate(request);
  if (answer) return answer;

  // The MCP server's public address is /mcp, which is also a page.
  if (request.nextUrl.pathname === MCP_PATH && isMcpClient(request)) {
    const url = request.nextUrl.clone();
    url.pathname = "/api/mcp";
    const headers = new Headers(request.headers);
    headers.set(MCP_PATH_HEADER, MCP_PATH);
    return NextResponse.rewrite(url, { request: { headers } });
  }

  const response = NextResponse.next();
  // Spend referrals: keep the FIRST referral code a visitor arrives with
  // (?ref=<code> or /r/<code>) so the CoinPay sign-in can credit their
  // referrer when the account is created. Never overwritten.
  if (!request.cookies.get(REF_COOKIE)) {
    const code = refFromUrl(request.nextUrl);
    if (code) response.cookies.set(REF_COOKIE, code, REF_COOKIE_OPTIONS);
  }
  return response;
}

export const config = {
  // Everything but Next's own assets and static files. API routes stay
  // covered on purpose: a training crawler hitting the API gets 402 too.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map|woff|woff2|ttf|otf|mp3|mp4|webmanifest)$).*)",
  ],
};
