import type { WorldHttpResponse } from './types.js';

const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** Buffer a provider preview response with a hard ceiling. A task-controlled
 * service must not be able to exhaust control-plane memory with one response. */
export async function boundedResponseBody(
  response: Response,
  maxBytes = positiveBytes(process.env.KARMAX_MAX_PREVIEW_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE_BYTES),
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel('preview response too large').catch(() => undefined);
        throw new Error(`preview response exceeds ${Math.floor(maxBytes / 1024 / 1024)} MiB`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function positiveBytes(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/** A provider's fetched preview response as a {@link WorldHttpResponse}. Each
 * `Set-Cookie` stays its own value: joined with commas, as `Headers` joins
 * every other repeated header, one cookie's `Expires=Thu, 01 Jan …` could not
 * be told from the next cookie. */
export async function worldHttpResponse(response: Response): Promise<WorldHttpResponse> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => { if (key !== 'set-cookie') headers[key] = value; });
  const setCookies = response.headers.getSetCookie();
  return { status: response.status, headers, ...(setCookies.length ? { setCookies } : {}), body: await boundedResponseBody(response) };
}
