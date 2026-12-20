// Create or update the voice agents c0mpute chat rooms bring onto a call
// ("ChatGPT" and "Claude", apps/web/src/lib/rooms/voice-agents.ts) and print
// the line for the site's environment.
//
//   ELEVENLABS_API_KEY=... bun scripts/deploy-call-agents.ts
//
// Agents are found by name and updated, so run it again after changing a
// prompt. Optional: C0MPUTE_CALL_CHATGPT_LLM, C0MPUTE_CALL_CLAUDE_LLM (the
// model id ElevenLabs runs each on) and C0MPUTE_CALL_<ID>_VOICE.
// --dry prints the specs and deploys nothing.
import { deploy } from "@profullstack/voice-agent";
import { CALL_VOICES, callAgentSpecs } from "../apps/web/src/lib/rooms/voice-agents";

const specs = callAgentSpecs(process.env);
if (process.argv.includes("--dry")) {
  for (const s of specs) console.log(`${s.name}: llm ${s.llm}, voice ${s.voiceId}, sip ${s.sipNumber}\n${s.prompt}\n`);
  process.exit(0);
}
const apiKey = process.env.ELEVENLABS_API_KEY ?? "";
if (!apiKey) throw new Error("set ELEVENLABS_API_KEY");
const sips: string[] = [];
for (const [i, spec] of specs.entries()) {
  const d = await deploy(spec, { apiKey });
  console.log(`${spec.name}: ${d.created ? "created" : "updated"} ${d.agentId} (llm ${spec.llm})`);
  if (d.sip) sips.push(`${CALL_VOICES[i].id}=${d.sip}`);
  else console.error(`${spec.name}: no SIP address came back`);
}
console.log(`C0MPUTE_CALL_AGENT_SIP=${sips.join(",")}`);
