"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { type KnowledgeId, knowledgeAttribution, knowledgeCatalog } from "../lib/knowledge-catalog.ts";
import { mergeCaptions } from "../lib/live-transcript.ts";
import { initialVoiceState, VoiceSession } from "../lib/voice-session.ts";
import styles from "./page.module.css";

const VoiceAvatar = dynamic(() => import("../components/voice-avatar"), {
  ssr: false,
  // loading: () => <p role="status">アバターを準備しています。</p>,
  loading: () => null,
});

const phaseLabels = {
  idle: "待機中",
  connecting: "接続中",
  connected: "会話中",
  closing: "終了中",
  ended: "終了済",
  error: "エラー",
};

const cameraLabels = {
  unavailable: "カメラON",
  starting: "起動中…",
  on: "カメラOFF",
  stopping: "停止中…",
  off: "カメラON",
};

function Captions({ captions }: { captions: ReturnType<typeof mergeCaptions> }) {
  return (
    <section className={styles.transcript} aria-label="会話の履歴">
      {captions.length ? (
        // Safari needs an explicit list role when list-style is none.
        <ol className={styles.messages} role="list">
          {captions.map((caption) => (
            <li key={caption.id} className={caption.speaker === "user" ? styles.userMessage : styles.assistantMessage}>
              <p>
                <span className={styles.speaker}>{caption.speaker === "user" ? "YOU：" : "AI："}</span>
                {caption.text}
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className={styles.empty}>会話の履歴がここに表示されます。</p>
      )}
    </section>
  );
}

export default function Home() {
  const [state, setState] = useState(initialVoiceState);
  const [knowledgeIds, setKnowledgeIds] = useState<KnowledgeId[]>([]);
  const audio = useRef<HTMLAudioElement>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const controls = useRef<HTMLElement>(null);
  const session = useRef<VoiceSession | null>(null);
  const cameraStream = state.camera.status === "on" ? state.camera.stream : null;
  const getAvatarInput = useCallback(() => session.current?.getAvatarInput(), []);
  const active = ["connecting", "connected", "closing"].includes(state.phase);
  const phaseLabel = state.standby ? "発話待ち" : phaseLabels[state.phase];
  const callLabel = state.idleWarning ? "終了間近" : phaseLabel;

  useEffect(() => {
    const video = preview.current;
    if (!video || !cameraStream) return;
    video.srcObject = cameraStream;
    // Reveal the preview on narrow screens where the controls would cover it.
    controls.current?.hidePopover();
    return () => {
      video.srcObject = null;
    };
  }, [cameraStream]);

  useEffect(() => {
    const leave = () => session.current?.leave();
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      session.current?.leave();
    };
  }, []);

  function start() {
    if (!audio.current || active) return;
    session.current?.dispose();
    const connection = new VoiceSession(audio.current, setState, knowledgeIds);
    session.current = connection;
    void connection.start();
  }

  function stopCamera() {
    void session.current?.setCameraEnabled(false);
  }

  return (
    <main className={styles.main}>
      <VoiceAvatar getInput={getAvatarInput} />
      {cameraStream && (
        <div className={styles.preview}>
          <video ref={preview} autoPlay muted playsInline disablePictureInPicture aria-label="共有中のカメラ映像" />
          <button type="button" onClick={stopCamera}>
            共有を停止
          </button>
        </div>
      )}
      <nav className={styles.nav} aria-label="会話パネル">
        <button type="button" popoverTarget="controls-panel">
          <svg width={24} height={24} viewBox="0 0 24 24" role="img" aria-label="chat">
            <path
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeWidth={1.5}
              d="M4 10v4m4-7v10m4-13v16m4-13v10m4-7v4"
            ></path>
          </svg>
          <span className={styles.label} aria-live="polite">
            {state.playbackBlocked ? "再生を確認" : callLabel}
          </span>
        </button>
        <button type="button" popoverTarget="transcript-panel">
          <svg width={24} height={24} viewBox="0 0 24 24" role="img" aria-label="subtitle">
            <path
              fill="none"
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M20.25 8.511c.884.284 1.5 1.128 1.5 2.097v4.286c0 1.136-.847 2.1-1.98 2.193q-.51.041-1.02.072v3.091l-3-3q-2.031 0-4.02-.163a2.1 2.1 0 0 1-.825-.242m9.345-8.334a2 2 0 0 0-.476-.095a48.6 48.6 0 0 0-8.048 0c-1.131.094-1.976 1.057-1.976 2.192v4.286c0 .837.46 1.58 1.155 1.951m9.345-8.334V6.637c0-1.621-1.152-3.026-2.76-3.235A48.5 48.5 0 0 0 11.25 3c-2.115 0-4.198.137-6.24.402c-1.608.209-2.76 1.614-2.76 3.235v6.226c0 1.621 1.152 3.026 2.76 3.235q.865.113 1.74.194V21l4.155-4.155"
            ></path>
          </svg>
          <span className={styles.label}>履歴</span>
        </button>
        <button type="button" popoverTarget="sources-panel">
          <svg width={24} height={24} viewBox="0 0 24 24" role="img" aria-label="refs">
            <g fill="none" stroke="currentColor" strokeWidth={1.5}>
              <circle cx={12} cy={12} r={10}></circle>
              <ellipse cx={12} cy={12} rx={4} ry={10}></ellipse>
              <path strokeLinecap="round" strokeLinejoin="round" d="M2 12h20"></path>
            </g>
          </svg>
          <span className={styles.label}>参照</span>
        </button>
        <button type="button" popoverTarget="knowledge-panel">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width={24}
            height={24}
            viewBox="0 0 24 24"
            role="img"
            aria-label="knowledge"
          >
            <path
              fill="currentColor"
              d="M14.5 2a3.25 3.25 0 0 1 3.218 2.795a3.876 3.876 0 0 1 2.08 6.633A4 4 0 0 1 22 15v.25a4 4 0 0 1-3.367 3.95c-.431 1.613-1.901 2.8-3.627 2.8c-1.228 0-2.32-.59-3.006-1.504A3.75 3.75 0 0 1 8.994 22c-1.726 0-3.195-1.187-3.627-2.8A4 4 0 0 1 2 15.25V15a4 4 0 0 1 2.2-3.572a3.876 3.876 0 0 1 2.082-6.633A3.25 3.25 0 0 1 12 3.174A3.24 3.24 0 0 1 14.5 2m-5 1.5a1.75 1.75 0 0 0-1.75 1.75v.25a.75.75 0 0 1-.75.75h-.125a2.375 2.375 0 1 0 0 4.75h.375a.75.75 0 0 1 0 1.5h-.375l-.085-.003l-.04.003H6A2.5 2.5 0 0 0 3.5 15v.25a2.5 2.5 0 0 0 2.5 2.5a.75.75 0 0 1 .719.542l.026.14h.002A2.276 2.276 0 0 0 8.994 20.5a2.255 2.255 0 0 0 2.256-2.25V5.241A1.75 1.75 0 0 0 9.5 3.5m5 0a1.75 1.75 0 0 0-1.75 1.741V18.25c0 1.24 1.011 2.25 2.256 2.25a2.276 2.276 0 0 0 2.247-2.068h.002l.026-.14A.75.75 0 0 1 18 17.75a2.5 2.5 0 0 0 2.5-2.5V15a2.5 2.5 0 0 0-2.5-2.5h-.75q-.02 0-.041-.003l-.084.003h-.375a.75.75 0 0 1 0-1.5h.375a2.375 2.375 0 1 0 0-4.75H17a.75.75 0 0 1-.75-.75v-.25A1.75 1.75 0 0 0 14.5 3.5"
            ></path>
          </svg>
          {/*<span className={styles.label}>知識{knowledgeIds.length > 0 ? ` (${knowledgeIds.length})` : ""}</span>*/}
          <span className={styles.label}>知識</span>
        </button>
      </nav>

      <section
        ref={controls}
        id="controls-panel"
        popover="auto"
        className={styles.panel}
        aria-labelledby="controls-heading"
      >
        <div className={styles.heading}>
          <h2 id="controls-heading">チャット操作</h2>
          <button
            className={styles.close}
            type="button"
            popoverTarget="controls-panel"
            popoverTargetAction="hide"
            aria-label="チャット操作を閉じる"
          >
            <svg role="img" aria-label="close" width={24} height={24} viewBox="0 0 24 24">
              <path
                fill="currentColor"
                fillRule="evenodd"
                d="M2 12C2 6.477 6.477 2 12 2s10 4.477 10 10s-4.477 10-10 10S2 17.523 2 12m7.707-3.707a1 1 0 0 0-1.414 1.414L10.586 12l-2.293 2.293a1 1 0 1 0 1.414 1.414L12 13.414l2.293 2.293a1 1 0 0 0 1.414-1.414L13.414 12l2.293-2.293a1 1 0 0 0-1.414-1.414L12 10.586z"
                clipRule="evenodd"
              ></path>
            </svg>
          </button>
        </div>
        <div className={styles.status} role="status">
          <strong data-phase={state.phase}>{callLabel}</strong>
          {state.idleWarning ? (
            <p>
              まもなく自動終了します。
              {state.muted ? "ミュートを解除して話しかけてください。" : "続けるには話しかけてください。"}
            </p>
          ) : (
            <p>{state.message}</p>
          )}
        </div>
        {state.phase === "connected" && (
          <p className={styles.mode}>
            会話が60秒間途切れると自動終了します。発話待ちの間も料金がかかります。
            <br />
            <span id="camera-info" role="status">
              {state.camera.status === "unavailable"
                ? "この接続ではカメラを利用できません。"
                : cameraStream
                  ? "映像をOpenAIに送信中です。ミュート中も共有は続きます。"
                  : "カメラONで映像をOpenAIに送信します。映像の共有には追加料金がかかります。"}
            </span>
          </p>
        )}
        {state.camera.status === "off" && state.camera.error && (
          <p className={styles.mode} role="alert">
            {state.camera.error}
          </p>
        )}
        {/*<p className={styles.mode}>
          {knowledgeIds.length ? "選択したFAQから回答します（Web検索なし）。" : "Web検索を利用できます。"}
        </p>*/}
        {state.backend && (
          <p className={styles.mode} role="status">
            {state.backend}
          </p>
        )}
        <div className={styles.buttons}>
          <button type="button" className={styles.start} onClick={start} disabled={active}>
            開始
          </button>
          <button type="button" onClick={() => session.current?.stop()} disabled={!active || state.phase === "closing"}>
            終了
          </button>
          <button
            type="button"
            onClick={() => session.current?.toggleMute()}
            disabled={state.phase !== "connected"}
            aria-pressed={state.muted}
          >
            {state.muted ? "再開" : "ミュート"}
          </button>
          {state.phase === "connected" && (
            <button
              type="button"
              onClick={() => void session.current?.setCameraEnabled(!cameraStream)}
              aria-describedby="camera-info"
              disabled={state.camera.status !== "off" && state.camera.status !== "on"}
            >
              {cameraLabels[state.camera.status]}
            </button>
          )}
        </div>
        {state.playbackBlocked && (
          <div className={styles.notice} role="alert">
            <p>音声の再生がブラウザにより停止されています。</p>
            <button
              type="button"
              onClick={() => {
                void session.current?.resumePlayback();
              }}
            >
              音声を再生
            </button>
          </div>
        )}
      </section>
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption -- Live WebRTC captions are rendered in the transcript panel. */}
      <audio ref={audio} autoPlay playsInline aria-label="アシスタントの音声" />
      <section id="transcript-panel" popover="auto" className={styles.panel} aria-labelledby="transcript-heading">
        <div className={styles.heading}>
          <h2 id="transcript-heading">会話履歴</h2>
          <button
            className={styles.close}
            type="button"
            popoverTarget="transcript-panel"
            popoverTargetAction="hide"
            aria-label="会話履歴を閉じる"
          >
            <svg role="img" aria-label="close" width={24} height={24} viewBox="0 0 24 24">
              <path
                fill="currentColor"
                fillRule="evenodd"
                d="M2 12C2 6.477 6.477 2 12 2s10 4.477 10 10s-4.477 10-10 10S2 17.523 2 12m7.707-3.707a1 1 0 0 0-1.414 1.414L10.586 12l-2.293 2.293a1 1 0 1 0 1.414 1.414L12 13.414l2.293 2.293a1 1 0 0 0 1.414-1.414L13.414 12l2.293-2.293a1 1 0 0 0-1.414-1.414L12 10.586z"
                clipRule="evenodd"
              ></path>
            </svg>
          </button>
        </div>
        <Captions captions={mergeCaptions(state.user, state.assistant)} />
      </section>
      <section
        id="sources-panel"
        popover="auto"
        className={`${styles.panel} ${styles.sources}`}
        aria-labelledby="sources-heading"
      >
        <div className={styles.heading}>
          <h2 id="sources-heading">参照情報</h2>
          <button
            className={styles.close}
            type="button"
            popoverTarget="sources-panel"
            popoverTargetAction="hide"
            aria-label="参照を閉じる"
          >
            <svg role="img" aria-label="close" width={24} height={24} viewBox="0 0 24 24">
              <path
                fill="currentColor"
                fillRule="evenodd"
                d="M2 12C2 6.477 6.477 2 12 2s10 4.477 10 10s-4.477 10-10 10S2 17.523 2 12m7.707-3.707a1 1 0 0 0-1.414 1.414L10.586 12l-2.293 2.293a1 1 0 1 0 1.414 1.414L12 13.414l2.293 2.293a1 1 0 0 0 1.414-1.414L13.414 12l2.293-2.293a1 1 0 0 0-1.414-1.414L12 10.586z"
                clipRule="evenodd"
              ></path>
            </svg>
          </button>
        </div>
        {state.knowledgeSources.length > 0 && (
          <div>
            <h3>取得したFAQ</h3>
            <p className={styles.mode}>回答に使われていない項目も含みます。取得回数：{state.knowledgeLookups}</p>
            <ul>
              {state.knowledgeSources.map((source) => (
                <li key={source.url}>
                  <a href={source.url} target="_blank" rel="noopener noreferrer">
                    {source.title} ↗
                  </a>
                </li>
              ))}
            </ul>
            <p className={styles.mode}>
              {knowledgeAttribution.notice} 確認日：{knowledgeAttribution.retrievedAt}
            </p>
          </div>
        )}
        {state.sources.length === 0 && state.knowledgeSources.length === 0 && (
          <p>
            {state.searches > 0
              ? "検索は完了しました。参照 URL はまだ届いていません。天気など、参照 URL が返されない結果もあります。"
              : "参照情報はまだありません。"}
          </p>
        )}
        {state.sources.length > 0 && <h3>回答の出典</h3>}
        <ul>
          {state.sources.map((source) => (
            <li key={source.url}>
              <a href={source.url} target="_blank" rel="noopener noreferrer">
                {source.title} ↗
              </a>
            </li>
          ))}
        </ul>
      </section>
      <section id="knowledge-panel" popover="auto" className={styles.panel} aria-labelledby="knowledge-heading">
        <div className={styles.heading}>
          <h2 id="knowledge-heading">知識</h2>
          <button
            className={styles.close}
            type="button"
            popoverTarget="knowledge-panel"
            popoverTargetAction="hide"
            aria-label="知識を閉じる"
          >
            <svg role="img" aria-label="close" width={24} height={24} viewBox="0 0 24 24">
              <path
                fill="currentColor"
                fillRule="evenodd"
                d="M2 12C2 6.477 6.477 2 12 2s10 4.477 10 10s-4.477 10-10 10S2 17.523 2 12m7.707-3.707a1 1 0 0 0-1.414 1.414L10.586 12l-2.293 2.293a1 1 0 1 0 1.414 1.414L12 13.414l2.293 2.293a1 1 0 0 0 1.414-1.414L13.414 12l2.293-2.293a1 1 0 0 0-1.414-1.414L12 10.586z"
                clipRule="evenodd"
              ></path>
            </svg>
          </button>
        </div>
        <p id="knowledge-description" className={styles.mode}>
          <a href={knowledgeAttribution.url} target="_blank" rel="noopener noreferrer">
            国立国会図書館
          </a>
          のFAQを元に、デモ用に質問と回答を抜粋・要約したデータを利用しています。
          <br />
          選択すると、そのFAQだけを参照して回答します。未選択の場合はWeb検索を利用できます。変更は会話の終了後に行えます。
        </p>
        <fieldset className={styles.knowledgeOptions} disabled={active} aria-describedby="knowledge-description">
          {knowledgeCatalog.map((entry) => (
            <label key={entry.id}>
              <input
                type="checkbox"
                checked={knowledgeIds.includes(entry.id)}
                onChange={(event) => {
                  setKnowledgeIds((current) =>
                    event.target.checked ? [...current, entry.id] : current.filter((id) => id !== entry.id),
                  );
                }}
              />
              <span>
                {entry.title}
                <small>{entry.description}</small>
              </span>
            </label>
          ))}
        </fieldset>
        {/*<p className={styles.mode}>
          {knowledgeAttribution.notice}
        </p>*/}
      </section>
    </main>
  );
}
