export async function fetchSessionExport(
  path: string,
  format: "screenshot" | "xml",
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response> = fetch,
) {
  const response = await fetchImpl(path, {
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (
    response.type === "opaqueredirect" ||
    response.status === 401 ||
    (response.status >= 300 && response.status < 400)
  )
    throw new Error("请重新登录 WebADB");
  if (response.status === 403)
    throw new Error("当前账号没有访问 WebADB 的权限");
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.message || `导出失败 (${response.status})`);
  }

  const type = response.headers
    .get("Content-Type")
    ?.split(";")[0]
    .trim()
    .toLowerCase();
  if (type === "text/html") throw new Error("服务返回了网页，请检查登录状态");
  if (
    format === "xml"
      ? type !== "application/xml" && type !== "text/xml"
      : type !== "image/jpeg"
  )
    throw new Error("服务返回了错误的导出格式");
  const blob = await response.blob();
  if (format === "xml") {
    if (
      !/^\s*(?:<\?xml\s[^?]*\?>\s*)?<hierarchy(?:\s|\/?>)/.test(
        await blob.slice(0, 512).text(),
      )
    )
      throw new Error("无效的应用 XML");
  } else {
    const header = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
    if (header[0] !== 255 || header[1] !== 216 || header[2] !== 255)
      throw new Error("无效的 JPEG 截图");
  }
  return blob;
}
