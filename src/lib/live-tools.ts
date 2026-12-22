import type OpenAI from "openai";
import type { KnowledgeId } from "./knowledge-catalog.ts";
import type { LiveCommand } from "./live-config.ts";

export type Source = { url: string; title: string };
export type ToolState = {
  sources: Source[];
  knowledgeSources: Source[];
  knowledgeLookups: number;
  searches: number;
  backend: string;
};

type ToolCallbacks = {
  onChange: (change: Partial<ToolState> & { message?: string }) => void;
  onActivity: () => void;
  onFailure: (message: string) => void;
  send: (command: LiveCommand) => boolean;
};

type ToolBatch = {
  responseId: string;
  calls: { callId: string; output: Promise<string> }[];
  continuing: boolean;
};

export function sourceFromAnnotation(value: unknown): Source | null {
  if (!isRecord(value) || value.type !== "url_citation" || typeof value.url !== "string") return null;
  try {
    const url = new URL(value.url);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    return {
      url: url.href,
      title: typeof value.title === "string" ? value.title : url.hostname,
    };
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class LiveTools {
  private readonly callbacks: ToolCallbacks;
  private readonly knowledgeIds: readonly KnowledgeId[];
  private readonly abort = new AbortController();
  private readonly responses = new Set<string>();
  private readonly functionCalls = new Set<string>();
  private readonly toolBatches = new Map<string, ToolBatch>();
  private sources: Source[] = [];
  private readonly knowledgeSources = new Map<string, Source>();
  private searches = 0;
  private knowledgeLookups = 0;

  constructor(knowledgeIds: readonly KnowledgeId[], callbacks: ToolCallbacks) {
    this.knowledgeIds = knowledgeIds;
    this.callbacks = callbacks;
  }

  get awaitingResponse() {
    return this.responses.size > 0 || this.toolBatches.size > 0;
  }

  // The SDK types the Live envelope, but nested Responses events still need narrowing.
  handle({ event, delegation_id: delegationId }: OpenAI.Live.ResponseEvent) {
    if (this.abort.signal.aborted || !isRecord(event)) return;
    const id = isRecord(event.response) && typeof event.response.id === "string" ? event.response.id : undefined;
    const batch = typeof delegationId === "string" ? this.toolBatches.get(delegationId) : undefined;
    switch (event.type) {
      case "response.created":
        if (!id) return;
        this.callbacks.onActivity();
        this.responses.add(id);
        if (typeof delegationId === "string" && batch?.responseId !== id)
          this.toolBatches.set(delegationId, { responseId: id, calls: [], continuing: false });
        this.callbacks.onChange({ backend: "回答を確認しています…" });
        break;
      case "response.web_search_call.in_progress":
      case "response.web_search_call.searching":
        this.callbacks.onChange({ backend: "Web を検索しています…" });
        break;
      case "response.web_search_call.completed":
        this.callbacks.onActivity();
        this.searches++;
        this.callbacks.onChange({ searches: this.searches });
        break;
      case "response.completed":
      case "response.failed":
      case "response.incomplete":
      case "response.cancelled": {
        this.callbacks.onActivity();
        if (id) this.responses.delete(id);
        const completed = event.type === "response.completed";
        const backend = this.responses.size ? "回答を確認しています…" : "";
        this.callbacks.onChange({ backend: completed ? backend : "バックエンドの回答を完了できませんでした。" });
        if (typeof delegationId === "string" && batch && id === batch.responseId) {
          if (completed) void this.continueWithTools(delegationId, batch);
          else this.toolBatches.delete(delegationId);
        }
        break;
      }
      case "response.output_text.annotation.added":
        this.addSources([event.annotation]);
        break;
      case "response.output_item.done": {
        const item = event.item;
        if (!isRecord(item)) return;
        if (
          item.type === "function_call" &&
          typeof item.call_id === "string" &&
          !this.functionCalls.has(item.call_id)
        ) {
          if (!batch || batch.continuing) {
            this.callbacks.onFailure("FAQの呼び出しを確認できませんでした。会話を終了して再接続してください。");
            return;
          }
          this.functionCalls.add(item.call_id);
          batch.calls.push({ callId: item.call_id, output: this.executeFaq(item.name, item.arguments) });
        }
        if (Array.isArray(item.content)) {
          this.addSources(item.content.flatMap((part) => (Array.isArray(part?.annotations) ? part.annotations : [])));
        }
        break;
      }
    }
  }

  private addSources(annotations: unknown[]) {
    if (!annotations.length) return;
    const sources = new Map(this.sources.map((source) => [source.url, source]));
    for (const annotation of annotations) {
      const source = sourceFromAnnotation(annotation);
      if (source) sources.set(source.url, source);
    }
    this.sources = [...sources.values()].slice(-30);
    this.callbacks.onChange({ sources: this.sources });
  }

  private async executeFaq(name: unknown, args: unknown): Promise<string> {
    try {
      if (name !== "read_selected_faq" || !this.knowledgeIds.length || typeof args !== "string")
        throw new Error("Unsupported function");
      const parsed: unknown = JSON.parse(args);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length)
        throw new Error("Unexpected arguments");
      this.callbacks.onChange({ backend: "選択したFAQを参照しています…" });
      const response = await fetch("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        // The model cannot choose datasets, file paths or remote URLs.
        body: JSON.stringify({ knowledgeIds: this.knowledgeIds }),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new Error("FAQ lookup failed");
      const result = await response.json();
      if (!Array.isArray(result.groups) || !result.groups.length || !Array.isArray(result.sources))
        throw new Error("Invalid FAQ result");
      if (!this.abort.signal.aborted) {
        for (const entry of result.sources) {
          const source = sourceFromAnnotation({ ...entry, type: "url_citation" });
          if (source) this.knowledgeSources.set(source.url, source);
        }
        this.knowledgeLookups++;
        this.callbacks.onChange({
          knowledgeLookups: this.knowledgeLookups,
          knowledgeSources: [...this.knowledgeSources.values()],
        });
      }
      return JSON.stringify(result);
    } catch {
      if (!this.abort.signal.aborted)
        this.callbacks.onChange({ message: "FAQを取得できませんでした。選択した資料の内容は確認できていません。" });
      return JSON.stringify({ error: "選択されたFAQを取得できませんでした。推測で回答しないでください。" });
    }
  }

  private async continueWithTools(delegationId: string, batch: ToolBatch) {
    if (batch.continuing) return;
    batch.continuing = true;
    if (!batch.calls.length) {
      this.toolBatches.delete(delegationId);
      return;
    }
    const outputs = await Promise.all(
      batch.calls.map(async (call) => ({ callId: call.callId, output: await call.output })),
    );
    if (this.abort.signal.aborted || this.toolBatches.get(delegationId) !== batch) return;
    // Live requires all function results before one explicit response.create.
    for (const { callId, output } of outputs) {
      if (
        !this.callbacks.send({
          type: "response.item.create",
          event_id: crypto.randomUUID(),
          item: {
            type: "function_call_output",
            call_id: callId,
            output,
          },
        })
      ) {
        this.callbacks.onFailure("FAQの結果を送信できませんでした。接続を解放しましたが、終了確認は未完了です。");
        return;
      }
    }
    this.toolBatches.delete(delegationId);
    this.callbacks.onActivity();
    if (!this.callbacks.send({ type: "response.create", event_id: crypto.randomUUID() }))
      this.callbacks.onFailure("FAQの回答を再開できませんでした。接続を解放しましたが、終了確認は未完了です。");
  }

  dispose() {
    this.abort.abort();
    this.toolBatches.clear();
    this.responses.clear();
  }
}
