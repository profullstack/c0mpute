import { fetchPreflight, handleFetch } from "@/lib/webfetch/server";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

/** Public pages through the network's nodes, $0.001 each: lib/webfetch/server.ts. */
export const POST = handleFetch;
export const OPTIONS = fetchPreflight;
