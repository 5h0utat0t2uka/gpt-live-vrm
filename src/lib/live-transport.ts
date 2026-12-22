import { LiveDataChannel } from "openai/live/webrtc";
import type { ConnectServerEvent } from "openai/resources/live";
import type { KnowledgeId } from "./knowledge-catalog.ts";
import type { LiveCommand } from "./live-config.ts";

type TransportCallbacks = {
  onEvent: (event: ConnectServerEvent, id?: string) => void;
  onConnectionChange: (connected: boolean) => void;
  onFailure: (message: string) => void;
};

// Keep the native peer so the initial offer includes the camera transceiver and complete ICE candidates.
export class LiveTransport {
  readonly peer = new RTCPeerConnection();
  private readonly callbacks: TransportCallbacks;
  private readonly abort = new AbortController();
  private readonly seen = new Set<string>();
  private channel?: LiveDataChannel;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private requested = false;

  constructor(callbacks: TransportCallbacks) {
    this.callbacks = callbacks;
    this.peer.addEventListener("connectionstatechange", () => {
      if (this.abort.signal.aborted) return;
      clearTimeout(this.disconnectTimer);
      switch (this.peer.connectionState) {
        case "failed":
          callbacks.onFailure("通信が失敗しました。終了と最終利用時間は未確認です。");
          break;
        case "disconnected":
          callbacks.onConnectionChange(false);
          this.disconnectTimer = setTimeout(
            () => callbacks.onFailure("通信が切断されました。終了と最終利用時間は未確認です。"),
            8000,
          );
          break;
        case "connected":
          callbacks.onConnectionChange(true);
      }
    });
  }

  get sessionRequested() {
    return this.requested;
  }

  async connect(knowledgeIds: readonly KnowledgeId[]) {
    const { peer, callbacks } = this;
    const { signal } = this.abort;
    const channel = new LiveDataChannel(peer.createDataChannel("oai-events"));
    this.channel = channel;
    channel.onEvent((event) => {
      const id = "event_id" in event && typeof event.event_id === "string" ? event.event_id : undefined;
      if (id !== undefined) {
        if (this.seen.has(id)) return;
        this.seen.add(id);
        if (this.seen.size > 2000) {
          const oldest = this.seen.values().next();
          if (!oldest.done) this.seen.delete(oldest.value);
        }
      }
      callbacks.onEvent(event, id);
    });
    channel.onConnectionEvent((event) => {
      if (event.type === "closed") callbacks.onFailure("接続が閉じられました。終了と最終利用時間は未確認です。");
      if (event.type === "error" && event.error.code === "invalid_message")
        callbacks.onFailure("イベントを読み取れませんでした。終了確認は未完了です。");
    });

    const offer = await peer.createOffer();
    if (signal.aborted) return;
    await peer.setLocalDescription(offer);
    await this.gatherIce(peer);
    if (signal.aborted) return;
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new Error("接続情報を作成できませんでした。");

    // After sending the billable request, a normal stop must wait for session.started to close.
    this.requested = true;
    const response = await fetch("/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ sdp, knowledgeIds }),
      signal,
    });
    const result = await response.json();
    if (signal.aborted) return;
    if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : "接続を開始できませんでした。");
    if (typeof result.transport?.sdp !== "string") throw new Error("接続情報が不正です。");
    await peer.setRemoteDescription({ type: "answer", sdp: result.transport.sdp });
  }

  send(event: LiveCommand) {
    if (!this.channel) return false;
    try {
      this.channel.send(event);
      return true;
    } catch {
      return false;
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

  dispose() {
    this.abort.abort();
    clearTimeout(this.disconnectTimer);
    // The SDK adapter borrows the channel. We still own the channel and the peer.
    this.channel?.dispose();
    this.channel?.dataChannel.close();
    this.peer.close();
  }
}
