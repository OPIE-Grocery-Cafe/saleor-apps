/** The most body an internal account-deletion request may send. */
export const MAX_INTERNAL_BODY_BYTES = 4_096;

export class RequestTooLargeError extends Error {
  override name = "RequestTooLargeError";
}

/** The body as text, refusing it once more than `MAX_INTERNAL_BODY_BYTES` arrive, whatever Content-Length says. */
export async function readCappedText(request: Request): Promise<string> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) break;
    size += value.byteLength;
    if (size > MAX_INTERNAL_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RequestTooLargeError();
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

/** The JSON object in the text, or `{}` (every field missing) for invalid JSON or a non-object. */
export function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);

    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
