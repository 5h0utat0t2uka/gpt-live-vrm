import { readFileSync } from "node:fs";
import { authorizeSessionRequest, privateJson, readSmallJson } from "./api-request.ts";
import { type KnowledgeId, knowledgeAttribution, knowledgeCatalog } from "./knowledge-catalog.ts";

type FaqGroup = {
  id: KnowledgeId;
  items: { id: string; question: string; answer: string; sourceUrl: string }[];
};

// A static URL lets Next.js trace this server-side file into the deployment.
const faq: FaqGroup[] = JSON.parse(readFileSync(new URL("../data/knowledge/ndl-faq.json", import.meta.url), "utf8"));

export function parseKnowledgeIds(value: unknown): KnowledgeId[] {
  if (
    !Array.isArray(value) ||
    value.length > knowledgeCatalog.length ||
    value.some((id) => !knowledgeCatalog.some((entry) => entry.id === id)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error("Invalid knowledge selection");
  }
  return value as KnowledgeId[];
}

export function readSelectedFaq(ids: KnowledgeId[]) {
  const groups = faq.filter((group) => ids.includes(group.id));
  return {
    attribution: knowledgeAttribution,
    groups: groups.map((group) => ({
      ...group,
      title: knowledgeCatalog.find((entry) => entry.id === group.id)?.title,
    })),
    // These are retrieved sources, not a claim that every entry was cited in an answer.
    sources: groups.flatMap((group) =>
      [...new Set(group.items.map((item) => item.sourceUrl))].map((url) => ({
        url,
        title: `国立国会図書館：${knowledgeCatalog.find((entry) => entry.id === group.id)?.title}`,
      })),
    ),
  };
}

export async function lookupKnowledge(request: Request): Promise<Response> {
  const denied = authorizeSessionRequest(request);
  if (denied) return denied;
  try {
    const body = await readSmallJson(request);
    if (!body || typeof body !== "object" || !("knowledgeIds" in body))
      return privateJson({ error: "知識の選択が必要です。" }, 400);
    const ids = parseKnowledgeIds(body.knowledgeIds);
    if (!ids.length) return privateJson({ error: "知識が選択されていません。" }, 400);
    return privateJson(readSelectedFaq(ids));
  } catch {
    return privateJson({ error: "知識の選択またはリクエストが不正です。" }, 400);
  }
}
