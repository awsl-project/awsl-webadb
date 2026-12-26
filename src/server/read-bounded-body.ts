export async function readBoundedBody(
  res: Response,
  maxBytes: number,
): Promise<Buffer<ArrayBuffer>> {
  if (!res.body) {
    return Buffer.alloc(0);
  }
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body.cancel().catch(() => undefined);
    throw new Error("Response exceeds byte limit");
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Response exceeds byte limit");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, total);
  } finally {
    reader.releaseLock();
  }
}
