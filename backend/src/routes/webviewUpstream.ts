const MAX_UPSTREAM_RESPONSE_BYTES = 10 * 1024 * 1024;
export const UPSTREAM_TIMEOUT_MS = 30_000;

export async function readUpstreamBody(response: Response): Promise<Buffer> {
  // HEAD may describe a large representation in Content-Length without carrying a body.
  if (!response.body) return Buffer.alloc(0);

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_UPSTREAM_RESPONSE_BYTES) {
    await response.body.cancel();
    throw new Error("Upstream response too large");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_UPSTREAM_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("Upstream response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}
