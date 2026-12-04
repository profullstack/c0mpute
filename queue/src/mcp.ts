import type { Core, Principal } from './core.ts';
import { HttpError } from './util.ts';

/**
 * MCP over stateless streamable HTTP (plain JSON responses, no session). Tools go through the
 * same tenant-scoped core as the HTTP API and return IDs and artifact references, so an agent
 * can submit, walk away and poll later.
 */
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });

export const TOOLS = [
  { name: 'queue_limits', description: 'Published limits, presets and retention of this queue.', inputSchema: obj({}) },
  {
    name: 'queue_create_input',
    description: 'Register a media file to upload. Returns input_id and a time-limited PUT url. PUT the bytes there, then call queue_finalize_input.',
    inputSchema: obj({ filename: str('Original file name'), size_bytes: { type: 'integer' }, md5: str('MD5 of the file, hex') }, ['size_bytes', 'md5']),
  },
  {
    name: 'queue_finalize_input',
    description: 'Verify the uploaded size and checksum. The input_id is usable in submissions once this returns status "ready".',
    inputSchema: obj({ input_id: str('Input ID') }, ['input_id']),
  },
  {
    name: 'queue_submit',
    description: 'Submit up to 100 input/preset pairs as one group. Returns the group ID and one job ID per pair. Reusing idempotency_key with the same body returns the original IDs.',
    inputSchema: obj(
      {
        jobs: { type: 'array', minItems: 1, maxItems: 100, items: obj({ input_id: str('Input ID'), preset: str('Preset name, e.g. h264-720p'), preset_version: { type: 'integer' } }, ['input_id', 'preset']) },
        name: str('Optional label for the group'),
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
    name: 'queue_result',
    description: 'Artifact reference for a succeeded job: a time-limited download url, size, md5 and when retention ends.',
    inputSchema: obj({ job_id: str('Job ID') }, ['job_id']),
  },
];

async function call(core: Core, limits: () => unknown, p: Principal, name: string, a: any): Promise<unknown> {
  switch (name) {
    case 'queue_limits': return limits();
    case 'queue_create_input': return core.createInput(p, a);
    case 'queue_finalize_input': return core.finalizeInput(p, String(a.input_id));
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
    case 'queue_result': return core.resultUrl(p, String(a.job_id));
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
        instructions: 'Transcode media on the c0mpute job queue. Upload with queue_create_input + queue_finalize_input, submit with queue_submit, then poll queue_status and fetch each success with queue_result.',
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
