import { listModels } from "@/lib/chat/completions";
import { infernet, json } from "@/lib/chat/server";
import { supportsTools } from "@/lib/chat/tools";
import { experts } from "@/lib/experts/catalog";
import { MODELS as HOSTED_MODELS } from "@/lib/models/api";

export const dynamic = "force-dynamic";

/**
 * OpenAI-shaped model list: what Infernet nodes on the network serve right now. Public.
 * `capabilities.tool_call`: the model takes `tools` on /v1/chat/completions (lib/chat/tools.ts).
 * `expert:<slug>`: the c0mpute Experts (free asks a day, then ask packs; GET /api/v1/experts).
 * `kind: "hosted"`: embedding, sparse and rerank models c0mpute nodes host themselves (DIP 0058),
 * with their `family` and `tasks` (encode | score). They are not chat models: call them through
 * /v1/embeddings or /v1/rerank (https://c0mpute.com/models).
 */
export async function GET() {
  try {
    const ids = await listModels(infernet);
    const created = Math.floor(Date.now() / 1000);
    // The model router (DIP 0035) first: it picks among the live models below.
    const anyTools = ids.some(supportsTools);
    const auto = ["auto", "auto:fast", "auto:standard", "auto:high", "auto:max"].map((id) => ({
      id,
      object: "model",
      created,
      owned_by: "c0mpute-router",
      capabilities: { tool_call: anyTools },
    }));
    return json({
      object: "list",
      data: [...auto, ...experts().map((m) => ({ id: `expert:${m.slug}`, object: "model", created, owned_by: "c0mpute-experts", name: m.name, capabilities: { tool_call: false } })), ...ids.map((id) => ({ id, object: "model", created, owned_by: "c0mpute", kind: "chat", capabilities: { tool_call: supportsTools(id) } })), ...hostedModels(created)],
    });
  } catch (e) {
    return json({ error: { message: e instanceof Error ? e.message : "models unavailable", code: 502 } }, 502);
  }
}

/** The models c0mpute hosts, kept apart from chat by `kind` and their endpoints. */
function hostedModels(created: number) {
  return HOSTED_MODELS.map((m) => ({
    id: m.id,
    object: "model",
    created,
    owned_by: "c0mpute",
    kind: "hosted",
    family: m.family,
    tasks: m.tasks,
    license: m.license,
    endpoints: m.tasks.includes("extract") ? ["/v1/extract"] : m.family === "rerank" || m.family === "colbert" ? ["/v1/rerank"] : m.tasks.includes("score") ? ["/v1/embeddings", "/v1/rerank"] : ["/v1/embeddings"],
    capabilities: { tool_call: false, chat: false },
  }));
}
