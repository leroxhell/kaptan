export const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;

const MAX_DOWNLOAD_LABEL = "256 МБ";

export const tooBigToDownload = (name: string): string =>
  `${name} больше ${MAX_DOWNLOAD_LABEL} — столько за раз не скачать. Возьмите файл через Shell, например kubectl cp.`;

async function responseError(response: Response): Promise<string> {
  try {
    const body = await response.json();
    if (body && typeof body.error === "string") return body.error;
  } catch {
  }
  return `HTTP ${response.status}`;
}

export async function saveResponse(response: Response, name: string, onProgress?: (bytes: number) => void): Promise<number> {
  if (!response.ok) throw new Error(await responseError(response));
  if (Number(response.headers.get("content-length")) > MAX_DOWNLOAD_BYTES) {
    throw new Error(tooBigToDownload(name));
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Поток файла не получен.");
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(tooBigToDownload(name));
    }
    onProgress?.(total);
  }
  const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: "application/octet-stream" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return total;
}
