import { AudioLevel } from "./audio-level.ts";
import type { KnowledgeId } from "./knowledge-catalog.ts";

const SILENCE_WARNING_MS = 45_000;
const SILENCE_LIMIT_MS = 60_000;

export type Caption = { id: string; text: string; start: number; end: number };

// Keep each speaker's ongoing caption intact, including during overlapping speech.
export function mergeCaptions(user: Caption[], assistant: Caption[]) {
  return [
    ...user.map((caption) => ({ ...caption, id: `user:${caption.id}`, speaker: "user" as const })),
    ...assistant.map((caption) => ({ ...caption, id: `assistant:${caption.id}`, speaker: "assistant" as const })),
  ].sort((a, b) => a.start - b.start);
}

export type Source = { url: string; title: string };
type CameraState =
  | { status: "unavailable" | "starting" | "stopping" }
  | { status: "off"; error?: string }
  | { status: "on"; stream: MediaStream };

export type VoiceState = {
  phase: "idle" | "connecting" | "connected" | "closing" | "ended" | "error";
  message: string;
  muted: boolean;
  camera: CameraState;
  standby: boolean;
  idleWarning: boolean;
  playbackBlocked: boolean;
  seconds: number;
  finalized: boolean;
  user: Caption[];
  assistant: Caption[];
  sources: Source[];
  knowledgeSources: Source[];
  knowledgeLookups: number;
  searches: number;
  backend: string;
  events: { id: string; type: string }[];
};

export const initialVoiceState: VoiceState = {
  phase: "idle",
  message: "開始するとマイクの許可を求められます。",
  muted: false,
  camera: { status: "off" },
  standby: false,
  idleWarning: false,
  playbackBlocked: false,
  seconds: 0,
  finalized: false,
  user: [],
  assistant: [],
  sources: [],
  knowledgeSources: [],
  knowledgeLookups: 0,
  searches: 0,
  backend: "",
  events: [],
};

export function appendCaption(captions: Caption[], event: Record<string, unknown>): Caption[] {
  if (typeof event.delta !== "string" || typeof event.start_ms !== "number" || typeof event.end_ms !== "number")
    return captions;
  const last = captions.at(-1);
  if (last && event.start_ms >= last.start && event.start_ms - last.end < 1500) {
    return [...captions.slice(0, -1), { ...last, text: last.text + event.delta, end: event.end_ms }];
  }
  return [
    ...captions,
    {
      id: String(event.event_id ?? `${event.start_ms}-${captions.length}`),
      text: event.delta,
      start: event.start_ms,
      end: event.end_ms,
    },
  ].slice(-200);
}

export function sourceFromAnnotation(value: unknown): Source | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("type" in value) ||
    value.type !== "url_citation" ||
    !("url" in value) ||
    typeof value.url !== "string"
  )
    return null;
  try {
    const url = new URL(value.url);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return null;
    return {
      url: url.href,
      title: "title" in value && typeof value.title === "string" ? value.title : url.hostname,
    };
  } catch {
    return null;
  }
}

// Each instance owns a call: stale callbacks cannot affect a subsequent call.
export class VoiceSession {
  private state: VoiceState = { ...initialVoiceState };
  private peer: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private microphone: MediaStream | null = null;
  private video: RTCRtpTransceiver | null = null;
  private cameraTrack: MediaStreamTrack | null = null;
  private abort = new AbortController();
  private startupTimer: ReturnType<typeof setTimeout> | undefined;
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  private disconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private callTimer: ReturnType<typeof setTimeout> | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private lastActivity = 0;
  private endedForSilence = false;
  private disposed = false;
  private requested = false;
  private ready = false;
  private closing = false;
  private seen = new Set<string>();
  private responses = new Set<string>();
  private knowledgeIds: KnowledgeId[];
  private toolAbort = new AbortController();
  private functionCalls = new Set<string>();
  private toolBatches = new Map<
    string,
    {
      responseId: string;
      calls: { callId: string; output: Promise<string> }[];
      continuing: boolean;
    }
  >();
  private audio: HTMLAudioElement;
  private audioLevel = new AudioLevel();
  private onChange: (state: VoiceState) => void;

  constructor(audio: HTMLAudioElement, onChange: (state: VoiceState) => void, knowledgeIds: KnowledgeId[] = []) {
    this.audio = audio;
    this.onChange = onChange;
    this.knowledgeIds = [...knowledgeIds];
  }

  private update(change: Partial<VoiceState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...change };
    this.onChange(this.state);
  }

  private finish(message: string, finalized = false) {
    this.update({
      phase: finalized ? "ended" : "error",
      message,
      finalized,
      muted: false,
      camera: { status: "off" },
      standby: false,
      idleWarning: false,
      playbackBlocked: false,
      backend: "",
    });
    this.dispose();
  }

  private recordActivity() {
    this.lastActivity = Date.now();
    if (this.state.idleWarning) this.update({ idleWarning: false });
  }

  private get awaitingResponse() {
    return this.responses.size > 0 || this.toolBatches.size > 0;
  }

  private checkSilence() {
    if (this.disposed || this.closing) return;
    // Audio can outlast its transcript. Sample playback independently of VRM rendering.
    if (this.awaitingResponse || this.getOutputLevel() > 0) this.recordActivity();
    const elapsed = Date.now() - this.lastActivity;
    if (elapsed >= SILENCE_LIMIT_MS) {
      this.endedForSilence = true;
      this.stop();
      return;
    }
    if (elapsed >= SILENCE_WARNING_MS && !this.state.idleWarning) this.update({ idleWarning: true });
    const next = this.state.idleWarning ? SILENCE_LIMIT_MS : SILENCE_WARNING_MS;
    this.silenceTimer = setTimeout(() => this.checkSilence(), Math.min(250, next - elapsed));
  }

  private send(event: Record<string, unknown>) {
    if (this.channel?.readyState !== "open") return false;
    try {
      this.channel.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  async start() {
    // Run during the start button's user gesture, before microphone permission awaits.
    this.audioLevel.start();
    this.update({
      phase: "connecting",
      message: "マイクの許可と接続を待っています。",
    });
    try {
      if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia)
        throw new Error("HTTPS または localhost の対応ブラウザで開いてください。");
      const microphone = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (this.disposed) {
        microphone.getTracks().forEach((track) => {
          track.stop();
        });
        return;
      }
      this.microphone = microphone;
      this.startupTimer = setTimeout(
        () => this.finish("接続を確認できませんでした。接続は解放しましたが、終了と最終利用時間は未確認です。"),
        50_000,
      );
      const peer = new RTCPeerConnection();
      this.peer = peer;
      for (const track of microphone.getAudioTracks()) {
        peer.addTrack(track, microphone);
        track.addEventListener("ended", () => {
          if (!this.disposed) this.stop();
        });
      }
      peer.addEventListener("track", ({ track }) => {
        if (this.disposed || this.closing || track.kind !== "audio") return;
        const stream = new MediaStream([track]);
        this.audio.srcObject = stream;
        this.audioLevel.attach(stream);
        void this.resumePlayback();
      });
      peer.addEventListener("connectionstatechange", () => {
        if (this.disposed) return;
        clearTimeout(this.disconnectTimer);
        if (peer.connectionState === "failed") this.finish("通信が失敗しました。終了と最終利用時間は未確認です。");
        else if (peer.connectionState === "disconnected") {
          this.update({ message: "通信の復帰を待っています。" });
          this.disconnectTimer = setTimeout(
            () => this.finish("通信が切断されました。終了と最終利用時間は未確認です。"),
            8000,
          );
        } else if (peer.connectionState === "connected" && this.ready && !this.closing)
          this.update({ message: "接続中です。自由に話しかけてください。" });
      });
      // GPT-Live negotiates H.264 in the initial offer. Do not open the camera yet.
      const codecs = globalThis.RTCRtpSender?.getCapabilities?.("video")?.codecs;
      if (codecs?.some((codec) => codec.mimeType.toLowerCase() === "video/h264")) {
        this.video = peer.addTransceiver("video", { direction: "sendonly" });
      }
      const channel = peer.createDataChannel("oai-events");
      this.channel = channel;
      channel.addEventListener("message", ({ data }) => this.handleMessage(data));
      channel.addEventListener("close", () => {
        if (!this.disposed) this.finish("接続が閉じられました。終了と最終利用時間は未確認です。");
      });
      const offer = await peer.createOffer();
      if (this.disposed) return;
      await peer.setLocalDescription(offer);
      await this.gatherIce(peer);
      if (this.disposed) return;
      const sdp = peer.localDescription?.sdp;
      if (!sdp) throw new Error("接続情報を作成できませんでした。");
      this.requested = true;
      const response = await fetch("/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ sdp, knowledgeIds: this.knowledgeIds }),
        signal: this.abort.signal,
      });
      const result = await response.json();
      if (this.disposed) return;
      if (!response.ok)
        throw new Error(typeof result.error === "string" ? result.error : "接続を開始できませんでした。");
      if (typeof result.transport?.sdp !== "string") throw new Error("接続情報が不正です。");
      await peer.setRemoteDescription({
        type: "answer",
        sdp: result.transport.sdp,
      });
      // POST already starts the session; do not send session.start.
    } catch (error) {
      if (this.disposed) return;
      const message =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "マイクの使用が許可されていません。ブラウザのサイト設定を確認してください。"
          : error instanceof DOMException && error.name === "NotFoundError"
            ? "使用できるマイクが見つかりません。"
            : error instanceof Error
              ? error.message
              : "接続に失敗しました。";
      this.finish(message);
    }
  }

  private gatherIce(peer: RTCPeerConnection) {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", check);
        this.abort.signal.removeEventListener("abort", cancel);
      };
      const check = () => {
        if (peer.iceGatheringState === "complete") {
          cleanup();
          resolve();
        }
      };
      const cancel = () => {
        cleanup();
        reject(new Error("接続を中止しました。"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("ネットワーク接続の準備がタイムアウトしました。"));
      }, 10_000);
      peer.addEventListener("icegatheringstatechange", check);
      this.abort.signal.addEventListener("abort", cancel, { once: true });
      if (this.abort.signal.aborted) cancel();
      else check();
    });
  }

  private handleMessage(data: unknown) {
    if (this.disposed || typeof data !== "string") return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data);
    } catch {
      this.finish("イベントを読み取れませんでした。終了確認は未完了です。");
      return;
    }
    if (!event || typeof event.type !== "string") return;
    if (typeof event.event_id === "string") {
      if (this.seen.has(event.event_id)) return;
      this.seen.add(event.event_id);
      if (this.seen.size > 2000) this.seen.delete(this.seen.values().next().value as string);
    }
    if (!event.type.endsWith(".delta") && event.type !== "session.usage.updated")
      this.update({
        events: [
          ...this.state.events,
          {
            id: String(event.event_id ?? crypto.randomUUID()),
            type: event.type,
          },
        ].slice(-30),
      });
    switch (event.type) {
      case "session.started":
        if (this.ready) break;
        this.ready = true;
        clearTimeout(this.startupTimer);
        if (this.closing) {
          this.requestClose();
          break;
        }
        this.update({
          phase: "connected",
          camera: { status: this.video?.currentDirection === "sendonly" ? "off" : "unavailable" },
          standby: true,
          message: "接続中です。自由に話しかけてください。",
        });
        this.recordActivity();
        this.checkSilence();
        // Demo safeguard, not a server-enforced billing quota.
        this.callTimer = setTimeout(() => this.stop(), 10 * 60_000);
        break;
      case "session.paused":
        // Standby is part of the same silent interval, not a fresh minute.
        if (this.ready && !this.closing) this.update({ standby: true });
        break;
      case "session.resumed":
        if (this.ready && !this.closing) {
          this.recordActivity();
          this.update({ standby: false });
        }
        break;
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        const speaker = event.type === "session.input_transcript.delta" ? "user" : "assistant";
        if (this.ready && !this.closing && typeof event.delta === "string" && event.delta.trim()) {
          this.recordActivity();
          if (this.state.standby) this.update({ standby: false });
        }
        this.update({ [speaker]: appendCaption(this.state[speaker], event) });
        break;
      }
      case "session.usage.updated":
      case "session.closed": {
        const usage = event.usage as { seconds?: unknown } | undefined;
        if (typeof usage?.seconds === "number") this.update({ seconds: usage.seconds });
        if (event.type === "session.closed")
          this.finish(
            this.endedForSilence
              ? "60秒間会話がなかったため、自動で終了しました。"
              : `会話を終了しました。${event.reason === "close_requested" ? "" : "サーバーから終了が通知されました。"}`,
            true,
          );
        break;
      }
      case "response.event":
        this.handleResponse(event.event, event.delegation_id);
        break;
      case "error":
        this.update({
          message: "API が操作を受け付けませんでした。会話を終了して再接続してください。",
        });
        break;
    }
  }

  private handleResponse(value: unknown, delegationId: unknown) {
    if (!value || typeof value !== "object" || !("type" in value)) return;
    if (this.closing) return;
    const event = value as Record<string, unknown>;
    const response = event.response as { id?: string } | undefined;
    if (event.type === "response.web_search_call.completed") {
      this.recordActivity();
      this.update({ searches: this.state.searches + 1 });
    }
    if (event.type === "response.created" && response?.id) {
      this.recordActivity();
      this.responses.add(response.id);
      if (typeof delegationId === "string") {
        const current = this.toolBatches.get(delegationId);
        if (current?.responseId !== response.id)
          this.toolBatches.set(delegationId, { responseId: response.id, calls: [], continuing: false });
      }
      this.update({ backend: "回答を確認しています…" });
    }
    if (event.type === "response.web_search_call.in_progress" || event.type === "response.web_search_call.searching")
      this.update({ backend: "Web を検索しています…" });
    if (
      ["response.completed", "response.failed", "response.incomplete", "response.cancelled"].includes(
        String(event.type),
      )
    ) {
      this.recordActivity();
      if (response?.id) this.responses.delete(response.id);
      this.update({
        backend:
          event.type === "response.completed"
            ? this.responses.size
              ? "回答を確認しています…"
              : ""
            : "バックエンドの回答を完了できませんでした。",
      });
      if (typeof delegationId === "string") {
        const batch = this.toolBatches.get(delegationId);
        if (batch && response?.id === batch.responseId) {
          if (event.type === "response.completed") void this.continueWithTools(delegationId, batch);
          else this.toolBatches.delete(delegationId);
        }
      }
    }
    const annotations: unknown[] = [];
    if (event.type === "response.output_text.annotation.added") annotations.push(event.annotation);
    if (event.type === "response.output_item.done") {
      const item = event.item as
        | {
            type?: string;
            name?: string;
            call_id?: string;
            arguments?: string;
            content?: { annotations?: unknown[] }[];
          }
        | undefined;
      if (item?.type === "function_call" && typeof item.call_id === "string" && !this.functionCalls.has(item.call_id)) {
        const batch = typeof delegationId === "string" ? this.toolBatches.get(delegationId) : undefined;
        if (!batch || batch.continuing) {
          this.update({ message: "FAQの呼び出しを確認できませんでした。会話を終了して再接続してください。" });
          return;
        }
        this.functionCalls.add(item.call_id);
        batch.calls.push({ callId: item.call_id, output: this.executeFaq(item.name, item.arguments) });
      }
      for (const part of item?.content ?? []) annotations.push(...(part.annotations ?? []));
    }
    const sources = new Map(this.state.sources.map((source) => [source.url, source]));
    for (const annotation of annotations) {
      const source = sourceFromAnnotation(annotation);
      if (source) sources.set(source.url, source);
    }
    if (annotations.length) this.update({ sources: [...sources.values()].slice(-30) });
  }

  private async executeFaq(name: unknown, args: unknown): Promise<string> {
    try {
      if (name !== "read_selected_faq" || !this.knowledgeIds.length || typeof args !== "string")
        throw new Error("Unsupported function");
      const parsed: unknown = JSON.parse(args);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.keys(parsed).length)
        throw new Error("Unexpected arguments");
      this.update({ backend: "選択したFAQを参照しています…" });
      const response = await fetch("/api/knowledge", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        // The model cannot choose datasets, file paths or remote URLs.
        body: JSON.stringify({ knowledgeIds: this.knowledgeIds }),
        signal: AbortSignal.any([this.toolAbort.signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) throw new Error("FAQ lookup failed");
      const result = await response.json();
      if (!Array.isArray(result.groups) || !result.groups.length || !Array.isArray(result.sources))
        throw new Error("Invalid FAQ result");
      if (!this.disposed && !this.closing) {
        const sources = new Map(this.state.knowledgeSources.map((source) => [source.url, source]));
        for (const entry of result.sources) {
          const source = sourceFromAnnotation({ ...entry, type: "url_citation" });
          if (source) sources.set(source.url, source);
        }
        this.update({ knowledgeLookups: this.state.knowledgeLookups + 1, knowledgeSources: [...sources.values()] });
      }
      return JSON.stringify(result);
    } catch {
      if (!this.disposed && !this.closing)
        this.update({ message: "FAQを取得できませんでした。選択した資料の内容は確認できていません。" });
      return JSON.stringify({ error: "選択されたFAQを取得できませんでした。推測で回答しないでください。" });
    }
  }

  private async continueWithTools(
    delegationId: string,
    batch: {
      responseId: string;
      calls: { callId: string; output: Promise<string> }[];
      continuing: boolean;
    },
  ) {
    if (batch.continuing) return;
    batch.continuing = true;
    if (!batch.calls.length) {
      this.toolBatches.delete(delegationId);
      return;
    }
    const outputs = await Promise.all(
      batch.calls.map(async (call) => ({ callId: call.callId, output: await call.output })),
    );
    if (this.disposed || this.closing || this.toolBatches.get(delegationId) !== batch) return;
    // Live requires all function results before one explicit response.create.
    for (const { callId, output } of outputs) {
      if (
        !this.send({
          type: "response.item.create",
          event_id: crypto.randomUUID(),
          item: {
            type: "function_call_output",
            call_id: callId,
            output,
          },
        })
      ) {
        this.finish("FAQの結果を送信できませんでした。接続を解放しましたが、終了確認は未完了です。");
        return;
      }
    }
    this.toolBatches.delete(delegationId);
    this.recordActivity();
    if (!this.send({ type: "response.create", event_id: crypto.randomUUID() }))
      this.finish("FAQの回答を再開できませんでした。接続を解放しましたが、終了確認は未完了です。");
  }

  toggleMute() {
    if (!this.ready || this.closing || this.disposed) return;
    const muted = !this.state.muted;
    this.microphone?.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
    this.update({ muted });
  }

  async setCameraEnabled(enabled: boolean) {
    if (!this.ready || this.closing || this.disposed || !this.video) return;
    if (!enabled) return this.stopCamera();
    if (this.state.camera.status !== "off") return;

    this.update({ camera: { status: "starting" } });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user" } });
      const [track] = stream.getVideoTracks();
      if (this.closing || this.disposed) {
        track?.stop();
        return;
      }
      if (!track) throw new Error("Missing camera track");
      // Own the track before awaiting attachment so ending the call releases it immediately.
      this.cameraTrack = track;
      await this.video.sender.replaceTrack(track);
      if (this.closing || this.disposed) return;
      const ended = () => {
        if (this.cameraTrack === track) void this.stopCamera("カメラの接続が切れました。");
      };
      if (track.readyState === "ended") return ended();
      track.addEventListener("ended", ended, { once: true });
      this.update({ camera: { status: "on", stream } });
    } catch (error) {
      if (this.closing || this.disposed) return;
      this.cameraTrack?.stop();
      this.cameraTrack = null;
      const message =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "カメラの使用が許可されていません。ブラウザのサイト設定を確認してください。"
          : error instanceof DOMException && error.name === "NotFoundError"
            ? "使用できるカメラが見つかりません。"
            : "カメラの映像を共有できませんでした。音声で会話を続けられます。";
      this.update({ camera: { status: "off", error: message } });
    }
  }

  private async stopCamera(error?: string) {
    if (!this.cameraTrack) return;
    this.cameraTrack.stop();
    this.cameraTrack = null;
    if (!this.closing && !this.disposed) this.update({ camera: { status: "stopping" } });
    try {
      await this.video?.sender.replaceTrack(null);
    } catch {
      // Capture is already stopped even if the peer closed during detachment.
      error = "カメラを停止しました。映像トラックの切り離しは確認できませんでした。";
    }
    if (!this.closing && !this.disposed) this.update({ camera: { status: "off", error } });
  }

  async resumePlayback() {
    if (this.disposed || this.closing) return;
    this.audioLevel.resume();
    try {
      await this.audio.play();
      this.update({ playbackBlocked: false });
    } catch {
      this.update({ playbackBlocked: true });
    }
  }

  stop() {
    if (this.disposed || this.closing) return;
    this.closing = true;
    void this.stopCamera();
    clearTimeout(this.silenceTimer);
    clearTimeout(this.callTimer);
    this.toolAbort.abort();
    this.toolBatches.clear();
    this.audio.pause();
    this.microphone?.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    if (!this.requested) {
      this.update({
        phase: "ended",
        message: "接続を中止しました。",
        finalized: false,
      });
      this.dispose();
      return;
    }
    this.update({
      phase: "closing",
      message: this.endedForSilence
        ? "60秒間会話がなかったため、自動で終了しています。"
        : "マイクと再生を止め、終了確認を待っています。",
      muted: true,
      camera: { status: "off" },
      standby: false,
      idleWarning: false,
      playbackBlocked: false,
    });
    if (this.ready) this.requestClose();
    // During startup receive the SDP answer, then close after session.started.
  }

  getOutputLevel() {
    if (this.disposed || this.closing || this.audio.paused || this.audio.muted || this.state.playbackBlocked) return 0;
    return this.audioLevel.read() * this.audio.volume;
  }

  getAvatarInput() {
    if (!this.ready || this.closing || this.disposed) return;
    return {
      level: this.getOutputLevel(),
      thinking: this.awaitingResponse,
      caption: this.state.assistant.at(-1),
    };
  }

  private requestClose() {
    if (!this.send({ type: "session.close" })) {
      this.finish("終了要求を送れませんでした。最終利用時間は未確認です。");
      return;
    }
    this.closeTimer = setTimeout(
      () => this.finish("終了確認がタイムアウトしました。接続は解放しましたが、最終利用時間は未確認です。"),
      15_000,
    );
  }

  leave() {
    if (this.disposed) return;
    if (this.ready && !this.closing) this.send({ type: "session.close" });
    this.finish("ページを離れたため切断しました。終了と最終利用時間は未確認です。");
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    void this.stopCamera();
    this.toolAbort.abort();
    this.toolBatches.clear();
    clearTimeout(this.startupTimer);
    clearTimeout(this.closeTimer);
    clearTimeout(this.disconnectTimer);
    clearTimeout(this.callTimer);
    clearTimeout(this.silenceTimer);
    this.abort.abort();
    this.microphone?.getTracks().forEach((track) => {
      track.stop();
    });
    this.channel?.close();
    this.peer?.close();
    this.audioLevel.dispose();
    this.audio.pause();
    this.audio.srcObject = null;
  }
}
