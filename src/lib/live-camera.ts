export type CameraState =
  | { status: "unavailable" | "starting" | "stopping" }
  | { status: "off"; error?: string }
  | { status: "on"; stream: MediaStream };

export class LiveCamera {
  private readonly video?: RTCRtpTransceiver;
  private readonly onChange: (state: CameraState) => void;
  private cameraTrack: MediaStreamTrack | null = null;
  private disposed = false;
  private status: CameraState["status"] = "off";

  constructor(peer: RTCPeerConnection, onChange: (state: CameraState) => void) {
    this.onChange = onChange;
    // Negotiate H.264 before the offer without opening the camera.
    const codecs = globalThis.RTCRtpSender?.getCapabilities?.("video")?.codecs;
    if (codecs?.some((codec) => codec.mimeType.toLowerCase() === "video/h264")) {
      this.video = peer.addTransceiver("video", { direction: "sendonly" });
    }
  }

  get available() {
    return this.video?.currentDirection === "sendonly";
  }

  private update(state: CameraState) {
    if (this.disposed) return;
    this.status = state.status;
    this.onChange(state);
  }

  async setEnabled(enabled: boolean) {
    if (this.disposed || !this.video) return;
    if (!enabled) return this.stop();
    if (!this.available || this.status !== "off") return;

    this.update({ status: "starting" });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: "user" } });
      const [track] = stream.getVideoTracks();
      if (this.disposed) {
        track?.stop();
        return;
      }
      if (!track) throw new Error("Missing camera track");
      // Own the track before awaiting attachment so ending the call releases it immediately.
      this.cameraTrack = track;
      await this.video.sender.replaceTrack(track);
      if (this.disposed) return;
      const ended = () => {
        if (this.cameraTrack === track) void this.stop("カメラの接続が切れました。");
      };
      if (track.readyState === "ended") return ended();
      track.addEventListener("ended", ended, { once: true });
      this.update({ status: "on", stream });
    } catch (error) {
      if (this.disposed) return;
      this.cameraTrack?.stop();
      this.cameraTrack = null;
      const message =
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "カメラの使用が許可されていません。ブラウザのサイト設定を確認してください。"
          : error instanceof DOMException && error.name === "NotFoundError"
            ? "使用できるカメラが見つかりません。"
            : "カメラの映像を共有できませんでした。音声で会話を続けられます。";
      this.update({ status: "off", error: message });
    }
  }

  private async stop(error?: string) {
    if (!this.cameraTrack) return;
    this.cameraTrack.stop();
    this.cameraTrack = null;
    this.update({ status: "stopping" });
    try {
      await this.video?.sender.replaceTrack(null);
    } catch {
      // Capture is already stopped even if the peer closed during detachment.
      error = "カメラを停止しました。映像トラックの切り離しは確認できませんでした。";
    }
    this.update({ status: "off", error });
  }

  dispose() {
    this.disposed = true;
    void this.stop();
  }
}
