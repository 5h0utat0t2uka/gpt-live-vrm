import type OpenAI from "openai";

export type Caption = { id: string; text: string; start: number; end: number };

// Keep each speaker's ongoing caption intact, including during overlapping speech.
export function mergeCaptions(user: Caption[], assistant: Caption[]) {
  return [
    ...user.map((caption) => ({ ...caption, id: `user:${caption.id}`, speaker: "user" as const })),
    ...assistant.map((caption) => ({ ...caption, id: `assistant:${caption.id}`, speaker: "assistant" as const })),
  ].sort((a, b) => a.start - b.start);
}

type CaptionDelta = Pick<OpenAI.Live.InputTranscriptDeltaEvent, "delta" | "start_ms" | "end_ms"> & {
  event_id?: string;
};

// Keep short acknowledgments and each speaker's independent 1.5 s window for VRM cues.
export function appendCaption(captions: Caption[], event: CaptionDelta): Caption[] {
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
