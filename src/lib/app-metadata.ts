export async function fetchAppMetadata(
  url: string,
  signal: AbortSignal,
  fetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await fetcher(url, {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (response.ok) return await response.json();
      if (
        response.status !== 429 &&
        response.status !== 408 &&
        response.status < 500
      )
        return null;
      throw new Error(`应用资料请求失败 (${response.status})`);
    } catch (error) {
      if (attempt === 2 || signal.aborted) throw error;
      await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}
