import type { ConnectServerEvent } from "openai/resources/live";
import { AudioLevel } from "./audio-level.ts";
import type { KnowledgeId } from "./knowledge-catalog.ts";
import { type CameraState, LiveCamera } from "./live-camera.ts";
import { CallTimers } from "./live-idle.ts";
import { LiveTools, type ToolState } from "./live-tools.ts";
import { appendCaption, type Caption } from "./live-transcript.ts";
import { LiveTransport } from "./live-transport.ts";

export type VoiceState = ToolState & {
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

// Each instance owns a call: stale callbacks cannot affect a subsequent call.
export class VoiceSession {
  private state: VoiceState = { ...initialVoiceState };
  private readonly audio: HTMLAudioElement;
  private readonly audioLevel = new AudioLevel();
  private readonly onChange: (state: VoiceState) => void;
  private readonly knowledgeIds: readonly KnowledgeId[];
  private readonly tools: LiveTools;
  private readonly timers = new CallTimers({
    hasActivity: () => this.tools.awaitingResponse || this.getOutputLevel() > 0,
    onWarning: (idleWarning) => this.update({ idleWarning }),
    onLimit: (reason) => {
      this.endedForSilence = reason === "silence";
      this.stop();
    },
  });
  private transport?: LiveTransport;
  private camera?: LiveCamera;
  private microphone?: MediaStream;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private closeTimer?: ReturnType<typeof setTimeout>;
  private endedForSilence = false;
  private disposed = false;
  private ready = false;
  private closing = false;

  constructor(audio: HTMLAudioElement, onChange: (state: VoiceState) => void, knowledgeIds: KnowledgeId[] = []) {
    this.audio = audio;
    this.onChange = onChange;
    this.knowledgeIds = [...knowledgeIds];
    this.tools = new LiveTools(this.knowledgeIds, {
      onActivity: () => this.timers.recordActivity(),
      onChange: (change) => this.update(change),
      onFailure: (message) => this.finish(message),
      send: (event) => this.transport?.send(event) ?? false,
    });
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
      this.transport = new LiveTransport({
        onEvent: (event, id) => this.handleEvent(event, id),
        onFailure: (message) => this.finish(message),
        onConnectionChange: (connected) => {
          if (!connected) this.update({ message: "通信の復帰を待っています。" });
          else if (this.ready && !this.closing) this.update({ message: "接続中です。自由に話しかけてください。" });
        },
      });
      const { peer } = this.transport;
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
      this.camera = new LiveCamera(peer, (camera) => this.update({ camera }));
      await this.transport.connect(this.knowledgeIds);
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

  private handleEvent(event: ConnectServerEvent, id?: string) {
    if (this.disposed) return;
    if (!event.type.endsWith(".delta") && event.type !== "session.usage.updated")
      this.update({
        events: [...this.state.events, { id: id ?? crypto.randomUUID(), type: event.type }].slice(-30),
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
          camera: { status: this.camera?.available ? "off" : "unavailable" },
          standby: true,
          message: "接続中です。自由に話しかけてください。",
        });
        this.timers.start();
        break;
      case "session.paused":
        // Standby is part of the same silent interval, not a fresh minute.
        if (this.ready && !this.closing) this.update({ standby: true });
        break;
      case "session.resumed":
        if (this.ready && !this.closing) {
          this.timers.recordActivity();
          this.update({ standby: false });
        }
        break;
      case "session.input_transcript.delta":
      case "session.output_transcript.delta": {
        const speaker = event.type === "session.input_transcript.delta" ? "user" : "assistant";
        if (this.ready && !this.closing && typeof event.delta === "string" && event.delta.trim()) {
          this.timers.recordActivity();
          if (this.state.standby) this.update({ standby: false });
        }
        this.update({ [speaker]: appendCaption(this.state[speaker], event) });
        break;
      }
      case "session.usage.updated":
      case "session.closed": {
        if (typeof event.usage?.seconds === "number") this.update({ seconds: event.usage.seconds });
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
        this.tools.handle(event);
        break;
      case "error":
        this.update({
          message: "API が操作を受け付けませんでした。会話を終了して再接続してください。",
        });
        break;
    }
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
    if (!this.ready || this.closing || this.disposed) return;
    await this.camera?.setEnabled(enabled);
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

  private stopCallActivity() {
    this.camera?.dispose();
    this.timers.dispose();
    this.tools.dispose();
  }

  stop() {
    if (this.disposed || this.closing) return;
    this.closing = true;
    this.stopCallActivity();
    this.audio.pause();
    this.microphone?.getAudioTracks().forEach((track) => {
      track.enabled = false;
    });
    if (!this.transport?.sessionRequested) {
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
      thinking: this.tools.awaitingResponse,
      caption: this.state.assistant.at(-1),
    };
  }

  private requestClose() {
    if (!this.transport?.send({ type: "session.close" })) {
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
    if (this.ready && !this.closing) this.transport?.send({ type: "session.close" });
    this.finish("ページを離れたため切断しました。終了と最終利用時間は未確認です。");
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopCallActivity();
    clearTimeout(this.startupTimer);
    clearTimeout(this.closeTimer);
    this.microphone?.getTracks().forEach((track) => {
      track.stop();
    });
    this.transport?.dispose();
    this.audioLevel.dispose();
    this.audio.pause();
    this.audio.srcObject = null;
  }
}
