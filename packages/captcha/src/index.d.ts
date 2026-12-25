export declare const DEFAULT_URL: string;
export declare const TOKEN_KINDS: string[];
export declare const KINDS: CaptchaKind[];
export declare const PROVIDERS: ProviderName[];

export type ProviderName = "c0mpute" | "llm" | "capsolver" | "2captcha" | "nopecha" | "tools";
export type TokenKind = "recaptcha" | "recaptcha_v2" | "recaptcha_v3" | "hcaptcha" | "turnstile";
/** Solved only by capsolver, 2captcha (your own keys) or tools. The answer's `text` is the token. */
export interface TokenRequest {
  type: TokenKind;
  websiteUrl: string;
  siteKey: string;
  action?: string;
  cdata?: string;
  minScore?: number;
  invisible?: boolean;
}

export type CaptchaKind = "image" | "slider" | "gap" | "detect" | "audio" | "math";
export type Source = string | Uint8Array | ArrayBuffer | ArrayBufferView | Blob | Response;

export interface SolveOptions {
  /** image: digits, lower, upper, letters, alnum, lower_digits, upper_digits, or literal characters. */
  charset?: string;
  case?: "lower" | "upper" | "any";
  /** Expected answer length; the result then carries `length_ok`. */
  length?: number;
  /** Force the kind for a bare image source (default image). */
  type?: CaptchaKind;
  /** For an HTML Response: base URL to resolve the captcha <img src> against. */
  baseUrl?: string;
  /** For an HTML Response: how to fetch the captcha image (pass your cookie-carrying fetch). */
  fetchImage?: typeof fetch;
  imageInit?: RequestInit;
}

export interface CaptchaRequest extends SolveOptions {
  type?: CaptchaKind;
  kind?: CaptchaKind;
  image?: Source;
  background?: Source;
  audio?: Source;
  question?: string;
}

export interface CaptchaAnswer {
  v: 1;
  ok: boolean;
  kind: CaptchaKind | TokenKind;
  /** image / audio / math; the token for token captchas */
  text?: string;
  confidence?: number | null;
  length_ok?: boolean;
  /** slider / gap: centre of the target */
  x?: number;
  y?: number;
  /** detect */
  boxes?: [number, number, number, number][];
  /** audio: what whisper heard */
  transcript?: string;
  /** HTML input: the captcha image that was solved */
  src?: string;
  engine?: string;
  job_id?: string;
  worker_peer_id?: string;
  duration_ms?: number;
}

export interface SolverOptions {
  url?: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Time between polls of a paid solver (default 3 s). */
  pollMs?: number;
  /** Who solves, in order (default ["c0mpute"]). */
  providers?: ProviderName[] | string;
  llmUrl?: string;
  llmModel?: string;
  capsolverKey?: string;
  capsolverAppId?: string;
  twocaptchaKey?: string;
  nopechaKey?: string;
  toolsKey?: string;
  toolsUrl?: string;
  /** Who solves behind captcha-buster (default "2captcha"). */
  toolsProvider?: "2captcha" | "capsolver" | "nopecha";
  /** @deprecated use toolsProvider */
  toolsTool?: "twocaptcha.solve" | "capsolver.solve";
}

export interface Solver {
  url: string;
  providers: ProviderName[];
  solve(input: Source | CaptchaRequest | TokenRequest, options?: SolveOptions): Promise<CaptchaAnswer>;
  image(image: Source, options?: SolveOptions): Promise<CaptchaAnswer>;
  slider(piece: Source, background: Source): Promise<CaptchaAnswer>;
  gap(withGap: Source, clean: Source): Promise<CaptchaAnswer>;
  detect(image: Source): Promise<CaptchaAnswer>;
  audio(audio: Source, options?: SolveOptions): Promise<CaptchaAnswer>;
  math(question: string): Promise<CaptchaAnswer>;
}

export declare class UnsupportedCaptchaError extends Error {
  kind: string;
  siteKey?: string;
}
export declare class CaptchaError extends Error {
  status: number;
}

export declare function createSolver(options?: SolverOptions): Solver;
export declare function solveCaptcha(input: Source | CaptchaRequest, options?: SolveOptions): Promise<CaptchaAnswer>;
export declare function solveWith(options: SolveOptions): (input: Source | CaptchaRequest) => Promise<CaptchaAnswer>;
export declare function findCaptcha(
  html: string,
  baseUrl?: string,
): { kind: "image"; src: string } | { kind: "recaptcha" | "hcaptcha" | "turnstile"; siteKey?: string } | null;
export declare function sniff(bytes: Uint8Array | ArrayBuffer | ArrayBufferView): "image" | "audio" | null;
export declare function looksLikeQuestion(s: string): boolean;
export default solveCaptcha;
