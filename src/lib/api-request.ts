import { requireBasicAuth } from "./auth.ts";

export const privateJson = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });

function hasSameOrigin(request: Request) {
  const target = new URL(request.url);
  if (target.hostname === "localhost") {
    // NextURL normalizes loopback IPs to localhost. Recover only the actual
    // loopback authority, keeping the original scheme and port checks intact.
    const host = request.headers.get("host")?.toLowerCase();
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    const hostname = ["localhost", "127.0.0.1", "[::1]"].find(
      (name) => host === `${name}:${port}` || (!target.port && host === name),
    );
    if (!hostname) return false;
    target.hostname = hostname;
  }
  return request.headers.get("origin") === target.origin;
}

export function authorizeSessionRequest(request: Request): Response | null {
  const denied = requireBasicAuth(request);
  if (denied) return denied;
  if (!hasSameOrigin(request)) {
    return privateJson({ error: "同じサイトから接続してください。" }, 403);
  }
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return privateJson({ error: "JSON のリクエストが必要です。" }, 415);
  }
  return null;
}

export async function readSmallJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing body");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 65_536) {
        await reader.cancel();
        throw new Error("Body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
