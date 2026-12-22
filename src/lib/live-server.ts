import OpenAI from "openai";
import { authorizeSessionRequest, privateJson, readSmallJson } from "./api-request.ts";
import type { KnowledgeId } from "./knowledge-catalog.ts";
import { parseKnowledgeIds } from "./knowledge-server.ts";
import { sessionConfigForKnowledge } from "./live-config.ts";

export async function createSession(request: Request): Promise<Response> {
  const denied = authorizeSessionRequest(request);
  if (denied) return denied;
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return privateJson({ error: "OPENAI_API_KEY を設定してください。" }, 503);
  let sdp: string;
  let knowledgeIds: KnowledgeId[];
  try {
    const body = await readSmallJson(request);
    if (
      !body ||
      typeof body !== "object" ||
      !("sdp" in body) ||
      typeof body.sdp !== "string" ||
      !body.sdp.startsWith("v=0")
    ) {
      return privateJson({ error: "有効な SDP offer が必要です。" }, 400);
    }
    sdp = body.sdp;
    knowledgeIds = parseKnowledgeIds("knowledgeIds" in body ? body.knowledgeIds : []);
  } catch {
    return privateJson({ error: "リクエストの形式またはサイズが不正です。" }, 400);
  }
  try {
    // Session creation is billable. Never retry the POST or log raw requests and responses.
    const client = new OpenAI({
      apiKey,
      baseURL: "https://api.openai.com/v1",
      maxRetries: 0,
      timeout: 30_000,
      logLevel: "off",
      fetchOptions: { cache: "no-store" },
    });
    const { session, transport } = await client.live.create({
      session: sessionConfigForKnowledge(knowledgeIds),
      transport: { type: "webrtc", sdp },
    });
    if (typeof session?.id !== "string" || transport?.type !== "webrtc" || typeof transport.sdp !== "string")
      return privateJson({ error: "接続情報を確認できませんでした。" }, 502);
    return privateJson({ session: { id: session.id }, transport: { type: transport.type, sdp: transport.sdp } }, 201);
  } catch (error) {
    if (error instanceof OpenAI.APIError && error.status !== undefined) {
      console.error("Live session creation rejected", error.status, error.requestID);
      const message =
        error.status === 429
          ? "API の利用上限に達しました。時間をおいて再試行してください。"
          : "OpenAI に接続できませんでした。API の権限・課金・モデル設定を確認してください。";
      return privateJson({ error: message, upstreamStatus: error.status }, error.status === 429 ? 429 : 502);
    }
    return privateJson({ error: "接続がタイムアウトしたか、通信に失敗しました。自動再接続は行いません。" }, 502);
  }
}
