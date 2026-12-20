import type { Core, Principal } from './core.ts';
import { HttpError } from './util.ts';

/**
 * MCP over stateless streamable HTTP (plain JSON responses, no session). Tools go through the
 * same tenant-scoped core as the HTTP API and return IDs and artifact references, so an agent
 * can submit, walk away and poll later.
 */
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });

const JOBS = {
  type: 'array', minItems: 1, maxItems: 100,
  items: obj({ input_id: str('Input ID'), preset: str('Preset name from queue_tools or queue_limits, e.g. h264-720p, hls, audio-mp3, poster-jpg or ocr-text'), preset_version: { type: 'integer' } }, ['input_id', 'preset']),
};
const MAX_COST = str('The most this may be quoted at, in USD with at most six decimals, e.g. "2.50"');

export const TOOLS = [
  { name: 'queue_tools', description: 'The job types this queue runs (transcode, hls, audio, thumbnails, transcribe, speak, ocr), each with its presets, what it accepts and returns, its page, and whether a worker that can run it is online right now.', inputSchema: obj({}) },
  { name: 'queue_account', description: 'Where this account stands: the free monthly allowance and how much of it is used, what has been paid, credit, and whether billing is connected (with the link to connect it). Work beyond the free allowance is paid from the c0mpute balance when it is submitted.', inputSchema: obj({}) },
  { name: 'queue_limits', description: 'Published limits, presets (codec, size, kind, required encoders), price list, retention and who runs the jobs.', inputSchema: obj({}) },
  {
    name: 'queue_create_input',
    description: 'Register a media file to upload. Returns input_id and a time-limited PUT url. PUT the bytes there, then call queue_finalize_input. When upload.resumable is true the same url also takes the file in parts of upload.part_bytes, each with a "Content-Range: bytes <start>-<end>/<total>" header (202 until the last part, then 200); after a dropped connection call queue_upload_url and continue from received_bytes.',
    inputSchema: obj({ filename: str('Original file name'), size_bytes: { type: 'integer' }, md5: str('MD5 of the file, hex') }, ['size_bytes', 'md5']),
  },
  {
    name: 'queue_upload_url',
    description: 'For an input that is not finalized yet: a fresh PUT url and received_bytes, the number of bytes already stored. Continue a resumable upload from that byte, or start again from 0.',
    inputSchema: obj({ input_id: str('Input ID') }, ['input_id']),
  },
  {
    name: 'queue_finalize_input',
    description: 'Verify the uploaded size and checksum. The input_id is usable in submissions once this returns status "ready".',
    inputSchema: obj({ input_id: str('Input ID') }, ['input_id']),
  },
  {
    name: 'queue_quote',
    description: 'Price up to 100 input/preset pairs without submitting them. Returns quote_id, the cost per job and the total in USD, and when the quote expires. With max_cost_usd a total above it is refused. due_micros is what submitting it now would take from the c0mpute balance after the free allowance and credit; a quote itself charges nothing.',
    inputSchema: obj({ jobs: JOBS, max_cost_usd: MAX_COST, idempotency_key: str('Optional client-chosen key, 8 to 200 characters: the same key returns the same quote') }, ['jobs']),
  },
  {
    name: 'queue_submit',
    description: 'Submit up to 100 input/preset pairs as one group. Returns the group ID and one job ID per pair. Reusing idempotency_key with the same body returns the original IDs. max_cost_usd caps what this group and every rerun of it can be quoted at; when the queue has prices, it (or a quote_id that carries one) is required.',
    inputSchema: obj(
      {
        jobs: JOBS,
        name: str('Optional label for the group'),
        quote_id: str('Optional quote from queue_quote, for exactly these jobs'),
        max_cost_usd: MAX_COST,
        idempotency_key: str('Client-chosen key, 8 to 200 characters; keep it across retries'),
      },
      ['jobs', 'idempotency_key'],
    ),
  },
  {
    name: 'queue_status',
    description: 'Status of a group (counts and every job) or of one job with its attempt history. Pass group_id or job_id.',
    inputSchema: obj({ group_id: str('Group ID'), job_id: str('Job ID') }),
  },
  { name: 'queue_list_groups', description: 'Recent groups with their counts.', inputSchema: obj({ limit: { type: 'integer' } }) },
  {
    name: 'queue_cancel',
    description: 'Cancel a queued or running job, or every unfinished job of a group. Finished jobs keep their recorded state. Pass group_id or job_id.',
    inputSchema: obj({ group_id: str('Group ID'), job_id: str('Job ID') }),
  },
  {
    name: 'queue_retry',
    description: 'Run failed or canceled work again as new jobs linked to the originals, at the price first quoted and under the same cost cap. Pass job_id for one job or group_id for every failed or canceled job of a group. A job whose retry is queued, running or done is not retried again.',
    inputSchema: obj({ job_id: str('Job ID'), group_id: str('Group ID'), max_cost_usd: MAX_COST, idempotency_key: str('Optional client-chosen key, 8 to 200 characters') }),
  },
  {
    name: 'queue_result',
    description: 'Artifact reference for a succeeded job: a time-limited download url, size, md5 and when retention ends. An HLS preset gives one ZIP holding master.m3u8, the rendition playlists and the segments.',
    inputSchema: obj({ job_id: str('Job ID') }, ['job_id']),
  },
  {
    name: 'queue_preview',
    description: 'A time-limited url a browser or player can open to watch a succeeded job: the media file itself, or for an HLS preset the master playlist, served from the stored bundle.',
    inputSchema: obj({ job_id: str('Job ID') }, ['job_id']),
  },
  {
    name: 'queue_receipt',
    description: 'What ran and what it was quoted at: input and output checksums, attempts, time and bytes, quoted cost and the cost cap. Pass job_id (once it has finished) or group_id. The batch charge is what c0mpute confirmed.',
    inputSchema: obj({ job_id: str('Job ID'), group_id: str('Group ID') }),
  },
];

async function call(core: Core, limits: () => unknown, p: Principal, name: string, a: any): Promise<unknown> {
  switch (name) {
    case 'queue_limits': return limits();
    case 'queue_tools': return { tools: await core.tools() };
    case 'queue_account': return core.account(p);
    case 'queue_create_input': return core.createInput(p, a);
    case 'queue_upload_url': return core.inputUploadUrl(p, String(a.input_id));
    case 'queue_finalize_input': return core.finalizeInput(p, String(a.input_id));
    case 'queue_quote': return core.quote(p, String(a.idempotency_key ?? '') || null, a);
    case 'queue_submit': return core.submitGroup(p, String(a.idempotency_key ?? '') || null, a);
    case 'queue_list_groups': return { groups: await core.listGroups(p, Number(a.limit ?? 20)) };
    case 'queue_status':
      if (a.job_id) return { ...(await core.getJob(p, String(a.job_id))), attempt_history: await core.listAttempts(p, String(a.job_id)) };
      if (a.group_id) return core.getGroup(p, String(a.group_id));
      throw new HttpError(422, 'missing_id', 'pass group_id or job_id');
    case 'queue_cancel':
      if (a.job_id) return core.cancelJob(p, String(a.job_id));
      if (a.group_id) return core.cancelGroup(p, String(a.group_id));
      throw new HttpError(422, 'missing_id', 'pass group_id or job_id');
    case 'queue_retry':
      if (a.job_id) return core.retryJob(p, String(a.job_id), a, String(a.idempotency_key ?? '') || null);
      if (a.group_id) return core.rerun(p, String(a.group_id), a, String(a.idempotency_key ?? '') || null);
      throw new HttpError(422, 'missing_id', 'pass group_id or job_id');
    case 'queue_result': return core.resultUrl(p, String(a.job_id));
    case 'queue_preview': return core.previewUrl(p, String(a.job_id));
    case 'queue_receipt':
      if (a.job_id) return core.receipt(p, { jobId: String(a.job_id) });
      if (a.group_id) return core.receipt(p, { groupId: String(a.group_id) });
      throw new HttpError(422, 'missing_id', 'pass group_id or job_id');
    default: throw new HttpError(404, 'unknown_tool', `unknown tool ${name}`);
  }
}

async function one(core: Core, limits: () => unknown, p: Principal | null, m: any): Promise<unknown | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: m?.id ?? null, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return error(-32600, 'invalid request');
  if (m.id === undefined) return null; // notification
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: m.params?.protocolVersion ?? '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'c0mpute-queue', version: '0.1.0' },
        instructions: 'Run batch jobs on the c0mpute job queue: video transcoding, HLS packaging, audio extraction, thumbnails, speech to text, text to speech and OCR (queue_tools lists them and says which are available). Upload with queue_create_input + queue_finalize_input, price with queue_quote, submit with queue_submit (max_cost_usd caps the cost), then poll queue_status and fetch each success with queue_result, or watch it with queue_preview. queue_retry runs failed work again; queue_receipt says what ran and what was paid; queue_account shows the free allowance.',
      });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const text = (v: unknown, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v, isError });
      if (!p) return reply(text({ error: { code: 'unauthorized', message: 'send a tenant API key as a Bearer token' } }, true));
      try {
        return reply(text(await call(core, limits, p, String(m.params?.name), m.params?.arguments ?? {})));
      } catch (e) {
        if (e instanceof HttpError) return reply(text({ error: { code: e.code, message: e.message, details: e.details } }, true));
        throw e;
      }
    }
    default: return error(-32601, `method not found: ${m.method}`);
  }
}

export async function mcpHandler(core: Core, limits: () => unknown, p: Principal | null, body: any): Promise<unknown | null> {
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => one(core, limits, p, m)))).filter((x) => x !== null);
    return out.length ? out : null;
  }
  return one(core, limits, p, body);
}
