import { redact } from "./redact";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    method: string,
    url: string,
    body: string,
  ) {
    super(redact(`${method} ${pathOf(url)} -> ${status} ${body.slice(0, 200)}`));
  }
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** `fetch` with a timeout; throws `HttpError` on a non-2xx status unless `allow` lists it. */
export async function request(
  fetchFn: Fetch,
  method: string,
  url: string,
  init: RequestInit & { timeoutMs?: number; allow?: number[] } = {},
): Promise<Response> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, allow = [], ...rest } = init;
  const res = await fetchFn(url, {
    ...rest,
    method,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok && !allow.includes(res.status)) {
    throw new HttpError(res.status, method, url, await res.text().catch(() => ""));
  }
  return res;
}
