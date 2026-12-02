// The error every tool executor throws. `status` is the HTTP status the call
// answers with, `code` a short machine word (auth, forbidden, rate_limited,
// upstream, ...), and `retryAfter` the seconds a provider asked us to wait
// (HTTP 429). Messages never carry a credential (service.ts scrubs them too).

export class ToolError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = "tool_error",
    public retryAfter?: number,
  ) {
    super(message);
  }
}
