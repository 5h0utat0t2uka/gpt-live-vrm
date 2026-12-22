import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { KnowledgeId } from "../src/lib/knowledge-catalog.ts";
import { sourceFromAnnotation } from "../src/lib/live-tools.ts";
import { appendCaption, mergeCaptions } from "../src/lib/live-transcript.ts";
import { VoiceSession, type VoiceState } from "../src/lib/voice-session.ts";

class Track extends EventTarget {
  enabled = true;
  stopped = false;
  get readyState() {
    return this.stopped ? "ended" : "live";
  }
  stop() {
    this.stopped = true;
  }
}
class Stream {
  track = new Track();
  video = false;
  getTracks() {
    return [this.track];
  }
  getAudioTracks() {
    return this.video ? [] : this.getTracks();
  }
  getVideoTracks() {
    return this.video ? this.getTracks() : [];
  }
}
class Channel extends EventTarget {
  readyState = "open";
  sent: Record<string, unknown>[] = [];
  close() {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}
class Peer extends EventTarget {
  static current: Peer;
  channel = new Channel();
  connectionState = "new";
  iceGatheringState = "complete";
  localDescription = { sdp: "v=0\r\n" };
  closed = false;
  offers = 0;
  replacements: (Track | null)[] = [];
  video = {
    currentDirection: "sendonly",
    sender: {
      replaceTrack: async (track: Track | null) => {
        this.replacements.push(track);
      },
    },
  };
  constructor() {
    super();
    Peer.current = this;
  }
  addTrack() {}
  addTransceiver(kind: string, options: RTCRtpTransceiverInit) {
    assert.equal(this.offers, 0);
    assert.equal(kind, "video");
    assert.deepEqual(options, { direction: "sendonly" });
    return this.video;
  }
  createDataChannel() {
    return this.channel;
  }
  async createOffer() {
    this.offers++;
    return { type: "offer", sdp: "v=0\r\n" };
  }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  close() {
    this.closed = true;
  }
}
const descriptors = new Map<string, PropertyDescriptor | undefined>();
let microphone: Stream;
let cameras: Stream[];
let audio: {
  srcObject: unknown;
  paused: boolean;
  play: () => Promise<void>;
  pause: () => void;
};
let state: VoiceState;
let session: VoiceSession;
function define(name: string, value: unknown) {
  descriptors.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}
beforeEach(() => {
  microphone = new Stream();
  cameras = [];
  audio = {
    srcObject: null,
    paused: true,
    play: async () => {
      audio.paused = false;
    },
    pause: () => {
      audio.paused = true;
    },
  };
  define("navigator", {
    mediaDevices: {
      getUserMedia: async ({ audio, video }: MediaStreamConstraints) => {
        if (!video) return microphone;
        assert.equal(audio, false);
        const camera = new Stream();
        camera.video = true;
        cameras.push(camera);
        return camera;
      },
    },
  });
  define("RTCRtpSender", { getCapabilities: () => ({ codecs: [{ mimeType: "video/H264" }] }) });
  define("isSecureContext", true);
  define("RTCPeerConnection", Peer);
  define("MediaStream", Stream);
  define("fetch", async () =>
    Response.json(
      {
        session: { id: "live_test" },
        transport: { type: "webrtc", sdp: "answer" },
      },
      { status: 201 },
    ),
  );
  session = new VoiceSession(audio as unknown as HTMLAudioElement, (next) => {
    state = next;
  });
});
afterEach(() => {
  session.dispose();
  for (const [key, value] of descriptors) {
    if (value) Object.defineProperty(globalThis, key, value);
    else Reflect.deleteProperty(globalThis, key);
  }
  descriptors.clear();
});

test("full-duplex input stays enabled during assistant speech; close waits for final usage", async () => {
  await session.start();
  const peer = Peer.current;
  assert.equal(state.phase, "connecting");
  peer.channel.emit({ type: "session.started", event_id: "start" });
  peer.channel.emit({
    type: "session.output_transcript.delta",
    event_id: "out",
    delta: "こんにちは",
    start_ms: 0,
    end_ms: 100,
  });
  peer.channel.emit({
    type: "session.input_transcript.delta",
    event_id: "in",
    delta: "待って",
    start_ms: 50,
    end_ms: 150,
  });
  assert.equal(microphone.track.enabled, true);
  assert.equal(state.user[0].text, "待って");
  assert.equal(state.assistant[0].text, "こんにちは");
  assert.deepEqual(peer.channel.sent, []);
  session.toggleMute();
  assert.equal(microphone.track.enabled, false);
  session.toggleMute();
  assert.equal(microphone.track.enabled, true);
  session.stop();
  assert.equal(state.phase, "closing");
  assert.equal(microphone.track.enabled, false);
  assert.equal(peer.closed, false);
  assert.deepEqual(peer.channel.sent, [{ type: "session.close" }]);
  peer.channel.emit({
    type: "session.closed",
    event_id: "closed",
    usage: { seconds: 12.5 },
    reason: "close_requested",
  });
  assert.equal(state.finalized, true);
  assert.equal(state.seconds, 12.5);
  assert.equal(state.phase, "ended");
  assert.equal(peer.closed, true);
  assert.equal(microphone.track.stopped, true);
  peer.channel.emit({ type: "session.started" });
  assert.equal(state.phase, "ended");
});

test("avatar cues follow assistant captions and pending work only during a live call", async () => {
  await session.start();
  const { channel } = Peer.current;
  assert.equal(session.getAvatarInput(), undefined);
  channel.emit({ type: "session.started" });
  channel.emit({ type: "session.input_transcript.delta", delta: "はい", start_ms: 0, end_ms: 50 });
  assert.equal(session.getAvatarInput()?.caption, undefined);
  channel.emit({ type: "session.output_transcript.delta", delta: "う", start_ms: 100, end_ms: 160 });
  channel.emit({ type: "session.output_transcript.delta", delta: "ん", start_ms: 160, end_ms: 250 });
  assert.equal(session.getAvatarInput()?.caption?.text, "うん");
  assert.equal(session.getAvatarInput()?.thinking, false);
  backend({ type: "response.created", response: { id: "lookup" } });
  assert.equal(session.getAvatarInput()?.thinking, true);
  backend({ type: "response.failed", response: { id: "lookup" } });
  assert.equal(session.getAvatarInput()?.thinking, false);
  session.stop();
  assert.equal(session.getAvatarInput(), undefined);
});

test("camera sharing is opt-in and reuses the session, offer and audio track across toggles", async (t) => {
  const post = t.mock.method(globalThis, "fetch");
  await session.start();
  const peer = Peer.current;
  await session.setCameraEnabled(true);
  peer.channel.emit({ type: "session.started" });
  assert.equal(cameras.length, 0);
  assert.equal(state.camera.status, "off");
  session.toggleMute();
  await session.setCameraEnabled(true);
  assert.deepEqual(state.camera, { status: "on", stream: cameras[0] });
  assert.equal(microphone.track.enabled, false);
  session.toggleMute();
  await session.setCameraEnabled(false);
  assert.equal(cameras[0].track.stopped, true);
  assert.equal(state.camera.status, "off");
  await session.setCameraEnabled(true);
  assert.equal(cameras.length, 2);
  assert.equal(cameras[1].track.stopped, false);
  assert.deepEqual(peer.replacements, [cameras[0].track, null, cameras[1].track]);
  assert.equal(peer.offers, 1);
  assert.equal(post.mock.callCount(), 1);
  assert.deepEqual(peer.channel.sent, []);
  assert.equal(microphone.track.enabled, true);
  assert.equal(microphone.track.stopped, false);
  session.stop();
  assert.equal(cameras[1].track.stopped, true);
  assert.equal(state.camera.status, "off");
  assert.equal(state.phase, "closing");
  assert.deepEqual(peer.channel.sent, [{ type: "session.close" }]);
});

test("voice continues without requesting the camera if H.264 or a video sender is unavailable", async (t) => {
  t.mock.method(RTCRtpSender, "getCapabilities", () => ({ codecs: [{ mimeType: "video/VP8" }] }));
  const add = t.mock.method(Peer.prototype, "addTransceiver");
  await session.start();
  Peer.current.channel.emit({ type: "session.started" });
  await session.setCameraEnabled(true);
  assert.equal(add.mock.callCount(), 0);
  assert.equal(cameras.length, 0);
  assert.equal(state.camera.status, "unavailable");
  assert.equal(state.phase, "connected");
});

test("a rejected video direction keeps the call audio-only", async () => {
  await session.start();
  Peer.current.video.currentDirection = "inactive";
  Peer.current.channel.emit({ type: "session.started" });
  await session.setCameraEnabled(true);
  assert.equal(state.camera.status, "unavailable");
  assert.equal(state.phase, "connected");
  assert.equal(cameras.length, 0);
});

test("camera denial, failed attachment and device removal allow a retry without ending audio", async (t) => {
  await session.start();
  const { channel, video } = Peer.current;
  channel.emit({ type: "session.started" });
  t.mock.method(
    navigator.mediaDevices,
    "getUserMedia",
    async () => {
      throw new DOMException("denied", "NotAllowedError");
    },
    { times: 1 },
  );
  await session.setCameraEnabled(true);
  assert.ok(state.camera.status === "off" && state.camera.error?.includes("許可"));
  t.mock.method(
    video.sender,
    "replaceTrack",
    async () => {
      throw new Error("attachment failed");
    },
    { times: 1 },
  );
  await session.setCameraEnabled(true);
  assert.equal(cameras[0].track.stopped, true);
  assert.equal(state.camera.status, "off");
  await session.setCameraEnabled(true);
  cameras[1].track.dispatchEvent(new Event("ended"));
  await tick();
  assert.equal(state.camera.status, "off");
  assert.equal(cameras[1].track.stopped, true);
  assert.deepEqual(Peer.current.replacements, [cameras[1].track, null]);
  assert.equal(state.phase, "connected");
  assert.equal(microphone.track.stopped, false);
  assert.deepEqual(channel.sent, []);
});

test("a pending camera prompt cannot start sharing after the call ends", async (t) => {
  await session.start();
  const peer = Peer.current;
  peer.channel.emit({ type: "session.started" });
  const permission = Promise.withResolvers<Stream>();
  const ask = t.mock.method(navigator.mediaDevices, "getUserMedia", () => permission.promise);
  const starting = session.setCameraEnabled(true);
  await session.setCameraEnabled(true);
  assert.equal(ask.mock.callCount(), 1);
  session.stop();
  const late = new Stream();
  late.video = true;
  permission.resolve(late);
  await starting;
  assert.equal(late.track.stopped, true);
  assert.deepEqual(peer.replacements, []);
  assert.equal(state.camera.status, "off");
  assert.equal(state.phase, "closing");
});

test("losing the connection releases the camera even while replaceTrack is pending", async (t) => {
  await session.start();
  const peer = Peer.current;
  peer.channel.emit({ type: "session.started" });
  const attach = Promise.withResolvers<void>();
  t.mock.method(peer.video.sender, "replaceTrack", () => attach.promise, { times: 1 });
  const starting = session.setCameraEnabled(true);
  await tick();
  peer.channel.close();
  assert.equal(cameras[0].track.stopped, true);
  attach.resolve();
  await starting;
  assert.equal(state.camera.status, "off");
  assert.equal(state.phase, "error");
});

test("a silent first connection warns at 45s, closes once at 60s and waits for final usage", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await session.start();
  const { channel } = Peer.current;
  channel.emit({ type: "session.started" });
  assert.equal(state.standby, true);
  t.mock.timers.tick(44_999);
  assert.equal(state.idleWarning, false);
  channel.emit({ type: "session.usage.updated", usage: { seconds: 44 } });
  t.mock.timers.tick(1);
  assert.equal(state.idleWarning, true);
  await session.setCameraEnabled(true);
  assert.equal(state.standby, true);
  assert.equal(state.idleWarning, true);
  t.mock.timers.tick(14_999);
  assert.deepEqual(channel.sent, []);
  t.mock.timers.tick(1);
  assert.equal(state.phase, "closing");
  assert.equal(cameras[0].track.stopped, true);
  assert.equal(state.camera.status, "off");
  assert.equal(state.idleWarning, false);
  assert.equal(microphone.track.enabled, false);
  assert.equal(microphone.track.stopped, false);
  assert.equal(state.finalized, false);
  session.stop();
  channel.emit({ type: "session.resumed" });
  channel.emit({ type: "session.started" });
  assert.deepEqual(channel.sent, [{ type: "session.close" }]);
  channel.emit({ type: "session.closed", reason: "close_requested", usage: { seconds: 60 } });
  assert.equal(state.finalized, true);
  assert.equal(state.seconds, 60);
  assert.match(state.message, /60秒/);
  assert.equal(microphone.track.stopped, true);
});

test("waking and both speakers reset silence, while standby, muting and duplicate events do not", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await session.start();
  const { channel } = Peer.current;
  channel.emit({ type: "session.started" });
  t.mock.timers.tick(59_000);
  channel.emit({ type: "session.resumed" });
  assert.equal(state.standby, false);
  assert.equal(state.idleWarning, false);
  for (const speaker of ["input", "output"]) {
    t.mock.timers.tick(59_000);
    assert.equal(state.idleWarning, true);
    channel.emit({
      type: `session.${speaker}_transcript.delta`,
      event_id: speaker,
      delta: "はい",
      start_ms: 0,
      end_ms: 100,
    });
    assert.equal(state.idleWarning, false);
  }
  t.mock.timers.tick(15_000);
  channel.emit({ type: "session.paused" });
  assert.equal(state.standby, true);
  assert.equal(microphone.track.enabled, true);
  t.mock.timers.tick(30_000);
  assert.equal(state.idleWarning, true);
  session.toggleMute();
  channel.emit({ type: "session.output_transcript.delta", event_id: "output", delta: "はい" });
  channel.emit({ type: "session.input_transcript.delta", delta: " " });
  t.mock.timers.tick(15_000);
  assert.deepEqual(channel.sent, [{ type: "session.close" }]);
});

test("pending responses and audible playback postpone idle close even without transcript events", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await session.start();
  const { channel } = Peer.current;
  channel.emit({ type: "session.started" });
  backend({ type: "response.created", response: { id: "search" } });
  backend({ type: "response.web_search_call.searching" });
  t.mock.timers.tick(70_000);
  assert.equal(state.phase, "connected");
  assert.equal(state.idleWarning, false);
  backend({ type: "response.completed", response: { id: "search" } });
  let level = 0.5;
  t.mock.method(session, "getOutputLevel", () => level);
  t.mock.timers.tick(65_000);
  assert.equal(state.idleWarning, false);
  assert.deepEqual(channel.sent, []);
  level = 0;
  t.mock.timers.tick(60_000);
  assert.deepEqual(channel.sent, [{ type: "session.close" }]);
});

test("activity never extends the 10-minute limit and leaving during close sends no second request", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await session.start();
  const { channel } = Peer.current;
  channel.emit({ type: "session.started" });
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(30_000);
    channel.emit({ type: "session.resumed" });
  }
  assert.equal(state.phase, "closing");
  session.leave();
  t.mock.timers.tick(60_000);
  assert.deepEqual(channel.sent, [{ type: "session.close" }]);
  assert.equal(state.finalized, false);
});

test("ending before microphone permission resolves releases late tracks without connecting", async () => {
  let allow: (value: Stream) => void = () => {};
  Object.defineProperty(globalThis, "navigator", {
    value: {
      mediaDevices: {
        getUserMedia: () =>
          new Promise<Stream>((resolve) => {
            allow = resolve;
          }),
      },
    },
    configurable: true,
  });
  const starting = session.start();
  session.stop();
  allow(microphone);
  await starting;
  assert.equal(microphone.track.stopped, true);
  assert.equal(state.phase, "ended");
});

test("stopping during ICE gathering never creates a billable session", async (t) => {
  t.mock.method(Peer.prototype, "setLocalDescription", async function (this: Peer) {
    this.iceGatheringState = "gathering";
  });
  const create = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not create a session");
  });
  const starting = session.start();
  await tick();
  const peer = Peer.current;
  assert.equal(peer.iceGatheringState, "gathering");
  session.stop();
  await starting;
  assert.equal(state.phase, "ended");
  assert.equal(create.mock.callCount(), 0);
  assert.equal(peer.closed, true);
  assert.equal(microphone.track.stopped, true);
});

test("invalid SDK data channel messages release media and never confirm usage", async () => {
  await session.start();
  const { channel } = Peer.current;
  channel.emit({ type: "session.started" });
  await session.setCameraEnabled(true);
  channel.dispatchEvent(new MessageEvent("message", { data: "invalid private data" }));
  assert.equal(state.phase, "error");
  assert.equal(state.finalized, false);
  assert.doesNotMatch(state.message, /private data/);
  assert.equal(microphone.track.stopped, true);
  assert.equal(cameras[0].track.stopped, true);
  assert.equal(channel.readyState, "closed");
  channel.emit({ type: "session.closed", usage: { seconds: 123 } });
  assert.equal(state.finalized, false);
  assert.equal(state.seconds, 0);
});

test("transient disconnect recovers but a persistent disconnect cleans up once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await session.start();
  const peer = Peer.current;
  peer.channel.emit({ type: "session.started" });
  const change = (value: string) => {
    peer.connectionState = value;
    peer.dispatchEvent(new Event("connectionstatechange"));
  };
  change("disconnected");
  t.mock.timers.tick(7999);
  change("connected");
  t.mock.timers.tick(1);
  assert.equal(state.phase, "connected");
  change("disconnected");
  t.mock.timers.tick(8000);
  assert.equal(state.phase, "error");
  assert.equal(state.finalized, false);
  assert.equal(peer.closed, true);
  assert.equal(microphone.track.stopped, true);
});

test("cancel during SDP request completes handshake only to gracefully close", async () => {
  let respond: (value: Response) => void = () => {};
  Object.defineProperty(globalThis, "fetch", {
    value: () =>
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    configurable: true,
  });
  const starting = session.start();
  await new Promise((resolve) => setImmediate(resolve));
  session.stop();
  assert.equal(state.phase, "closing");
  respond(Response.json({ transport: { type: "webrtc", sdp: "answer" } }));
  await starting;
  Peer.current.channel.emit({ type: "session.started" });
  assert.equal(state.phase, "closing");
  assert.deepEqual(Peer.current.channel.sent, [{ type: "session.close" }]);
});

test("unexpected channel loss is not reported as successful finalization", async () => {
  await session.start();
  Peer.current.channel.emit({ type: "session.started" });
  Peer.current.channel.close();
  assert.equal(state.finalized, false);
  assert.equal(state.phase, "error");
  assert.equal(microphone.track.stopped, true);
});

test("close timeout releases the microphone without inventing final usage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await session.start();
  Peer.current.channel.emit({ type: "session.started" });
  session.stop();
  t.mock.timers.tick(15001);
  assert.equal(state.phase, "error");
  assert.equal(state.finalized, false);
  assert.equal(microphone.track.stopped, true);
});

test("autoplay rejection has a retry control state", async () => {
  audio.play = async () => {
    throw new Error("blocked");
  };
  await session.start();
  await session.resumePlayback();
  assert.equal(state.playbackBlocked, true);
  audio.play = async () => {};
  await session.resumePlayback();
  assert.equal(state.playbackBlocked, false);
});

test("captions preserve spaces, repeated words and speaker-independent timing", () => {
  const first = appendCaption([], { delta: "そう", start_ms: 0, end_ms: 100 });
  const next = appendCaption(first, {
    delta: " そうです",
    start_ms: 100,
    end_ms: 400,
  });
  assert.equal(next[0].text, "そう そうです");
  assert.equal(appendCaption(next, { delta: "次", start_ms: 3000, end_ms: 3200 }).length, 2);
});

test("chat orders speakers by speech time, including delayed captions and overlapping acknowledgments", () => {
  const user = appendCaption([], { event_id: "user-1", delta: "質問", start_ms: 0, end_ms: 1000 });
  const assistant = appendCaption([], { event_id: "assistant-1", delta: "はい", start_ms: 500, end_ms: 700 });
  // A delayed continuation must keep growing the caller's original bubble.
  const continued = appendCaption(user, { delta: "です", start_ms: 1000, end_ms: 1200 });
  const answered = appendCaption(assistant, { delta: "回答です", start_ms: 3000, end_ms: 4000 });
  const nextQuestion = appendCaption(continued, { delta: "次の質問", start_ms: 5000, end_ms: 6000 });
  assert.deepEqual(
    mergeCaptions(nextQuestion, answered).map(({ speaker, text }) => [speaker, text]),
    [
      ["user", "質問です"],
      ["assistant", "はい"],
      ["assistant", "回答です"],
      ["user", "次の質問"],
    ],
  );
  assert.equal(user[0].text, "質問");
  assert.equal(assistant[0].text, "はい");
  // Delayed input may need to appear before output already received.
  assert.equal(mergeCaptions([], answered)[0].speaker, "assistant");
  assert.equal(mergeCaptions(continued, answered)[0].speaker, "user");
});

test("citation URLs reject executable schemes and credentials", () => {
  assert.equal(sourceFromAnnotation({ type: "url_citation", url: "javascript:alert(1)" }), null);
  assert.equal(
    sourceFromAnnotation({
      type: "url_citation",
      url: "https://user:pass@example.com",
    }),
    null,
  );
  assert.deepEqual(
    sourceFromAnnotation({
      type: "url_citation",
      url: "https://example.com",
      title: "出典",
    }),
    { url: "https://example.com/", title: "出典" },
  );
});

test("hosted search without citations remains visible and later citations deduplicate", async () => {
  await session.start();
  const channel = Peer.current.channel;
  channel.emit({ type: "session.started" });
  channel.emit({
    type: "response.event",
    event_id: "search",
    event: { type: "response.web_search_call.completed" },
  });
  assert.equal(state.searches, 1);
  assert.equal(state.sources.length, 0);
  const annotation = {
    type: "url_citation",
    url: "https://example.com/article",
    title: "公式記事",
  };
  channel.emit({
    type: "response.event",
    event_id: "citation",
    event: { type: "response.output_text.annotation.added", annotation },
  });
  channel.emit({
    type: "response.event",
    event_id: "item",
    event: {
      type: "response.output_item.done",
      item: {
        type: "message",
        content: [{ type: "output_text", annotations: [annotation] }],
      },
    },
  });
  assert.equal(state.sources.length, 1);
  assert.equal(state.sources[0].title, "公式記事");
});

const faqResult = {
  groups: [{ id: "ndl-services", items: [{ id: "services-fee", answer: "入館は無料です。" }] }],
  sources: [{ url: "https://www.ndl.go.jp/help/services", title: "利用案内" }],
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

function backend(event: Record<string, unknown>, delegationId = "delegation_1") {
  Peer.current.channel.emit({ type: "response.event", delegation_id: delegationId, event });
}

function functionCall(callId = "call_1", name = "read_selected_faq", args = "{}") {
  backend({
    type: "response.output_item.done",
    item: { type: "function_call", call_id: callId, name, arguments: args },
  });
}

async function startKnowledge() {
  session.dispose();
  const ids: KnowledgeId[] = ["ndl-services"];
  session = new VoiceSession(
    audio as unknown as HTMLAudioElement,
    (next) => {
      state = next;
    },
    ids,
  );
  ids.push("ndl-reading"); // A caller's later mutation cannot change this session's selection.
  await session.start();
  Peer.current.channel.emit({ type: "session.started" });
  backend({ type: "response.created", response: { id: "response_1" } });
}

test("FAQ functions use the frozen selection, wait for all outputs, deduplicate and continue exactly once", async (t) => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  const resolvers: ((value: Response) => void)[] = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    assert.deepEqual(JSON.parse(String(init?.body)).knowledgeIds, ["ndl-services"]);
    if (url === "/api/session") return originalFetch(url, init);
    assert.equal(url, "/api/knowledge");
    calls.push(String(url));
    return new Promise<Response>((resolve) => {
      resolvers.push(resolve);
    });
  });
  await startKnowledge();
  functionCall();
  functionCall();
  functionCall("call_2");
  assert.equal(calls.length, 2);
  // Forwarded response.output is empty even when functions await results.
  backend({ type: "response.completed", response: { id: "response_1", output: [] } });
  resolvers[1](Response.json(faqResult));
  await tick();
  assert.equal(Peer.current.channel.sent.length, 0);
  resolvers[0](Response.json(faqResult));
  await tick();
  assert.deepEqual(
    Peer.current.channel.sent.map((event) => event.type),
    ["response.item.create", "response.item.create", "response.create"],
  );
  const item = Peer.current.channel.sent[0].item as { call_id: string; output: string };
  assert.equal(item.call_id, "call_1");
  assert.equal(JSON.parse(item.output).groups[0].id, "ndl-services");
  backend({ type: "response.completed", response: { id: "response_1", output: [] } });
  functionCall();
  await tick();
  assert.equal(Peer.current.channel.sent.length, 3);
  assert.equal(state.knowledgeSources.length, 1);
  assert.equal(state.sources.length, 0); // Retrieved FAQ is distinct from citations.
  assert.equal(state.knowledgeLookups, 2);
});

test("unsupported functions and model-chosen dataset arguments cannot fetch data", async (t) => {
  await startKnowledge();
  const call = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not fetch");
  });
  functionCall("bad_name", "other");
  functionCall("bad_args", "read_selected_faq", '{"knowledgeIds":["ndl-reading"]}');
  backend({ type: "response.completed", response: { id: "response_1" } });
  await tick();
  assert.equal(call.mock.callCount(), 0);
  assert.equal(Peer.current.channel.sent.length, 3);
  for (const event of Peer.current.channel.sent.slice(0, 2))
    assert.ok(JSON.parse((event.item as { output: string }).output).error);
});

test("FAQ lookup failure returns an explicit error to the backend without falling back to search", async (t) => {
  await startKnowledge();
  t.mock.method(globalThis, "fetch", async () => new Response("upstream secret", { status: 503 }));
  functionCall();
  backend({ type: "response.completed", response: { id: "response_1" } });
  await tick();
  const output = (Peer.current.channel.sent[0].item as { output: string }).output;
  assert.match(JSON.parse(output).error, /取得できません/);
  assert.doesNotMatch(output, /upstream secret/);
  assert.equal(state.knowledgeLookups, 0);
  assert.equal(state.searches, 0);
});

test("idle time restarts after pending FAQ results are sent, even after response.completed", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  await startKnowledge();
  const { channel } = Peer.current;
  const lookup = Promise.withResolvers<Response>();
  t.mock.method(globalThis, "fetch", () => lookup.promise);
  functionCall();
  backend({ type: "response.completed", response: { id: "response_1" } });
  t.mock.timers.tick(60_000);
  assert.equal(session.getAvatarInput()?.thinking, true);
  assert.equal(state.idleWarning, false);
  assert.equal(state.phase, "connected");
  lookup.resolve(Response.json(faqResult));
  await tick();
  assert.equal(session.getAvatarInput()?.thinking, false);
  assert.deepEqual(
    channel.sent.map((event) => event.type),
    ["response.item.create", "response.create"],
  );
  t.mock.timers.tick(59_999);
  assert.equal(state.phase, "connected");
  t.mock.timers.tick(1);
  assert.deepEqual(channel.sent.at(-1), { type: "session.close" });
});

test("ending a call aborts a pending FAQ lookup and never resumes a closed conversation", async (t) => {
  await startKnowledge();
  let signal: AbortSignal | undefined;
  let resolve: (response: Response) => void = () => {};
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Promise<Response>((done) => {
      resolve = done;
    });
  });
  functionCall();
  backend({ type: "response.completed", response: { id: "response_1" } });
  session.stop();
  assert.equal(signal?.aborted, true);
  resolve(Response.json(faqResult));
  await tick();
  assert.deepEqual(Peer.current.channel.sent, [{ type: "session.close" }]);
  assert.equal(state.knowledgeLookups, 0);
});

test("cancelled backend work discards late FAQ results instead of continuing another response", async (t) => {
  await startKnowledge();
  let resolve: (response: Response) => void = () => {};
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Promise<Response>((done) => {
        resolve = done;
      }),
  );
  functionCall();
  backend({ type: "response.completed", response: { id: "response_1" } });
  backend({ type: "response.cancelled", response: { id: "response_1" } });
  resolve(Response.json(faqResult));
  await tick();
  assert.deepEqual(Peer.current.channel.sent, []);
});
