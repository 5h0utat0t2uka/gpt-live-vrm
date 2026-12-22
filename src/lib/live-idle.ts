const SILENCE_WARNING_MS = 45_000;
const SILENCE_LIMIT_MS = 60_000;
const CALL_LIMIT_MS = 10 * 60_000;

type TimerCallbacks = {
  hasActivity: () => boolean;
  onWarning: (visible: boolean) => void;
  onLimit: (reason: "silence" | "duration") => void;
};

// These browser timers are demo safeguards, not a server-enforced billing limit.
export class CallTimers {
  private readonly callbacks: TimerCallbacks;
  private durationTimer?: ReturnType<typeof setTimeout>;
  private silenceTimer?: ReturnType<typeof setTimeout>;
  private lastActivity = 0;
  private warning = false;

  constructor(callbacks: TimerCallbacks) {
    this.callbacks = callbacks;
  }

  start() {
    this.recordActivity();
    this.durationTimer = setTimeout(() => this.callbacks.onLimit("duration"), CALL_LIMIT_MS);
    this.checkSilence();
  }

  recordActivity() {
    this.lastActivity = Date.now();
    if (this.warning) {
      this.warning = false;
      this.callbacks.onWarning(false);
    }
  }

  private checkSilence() {
    // Speech may outlast its transcript. Continue sampling while the VRM is not rendering.
    if (this.callbacks.hasActivity()) this.recordActivity();
    const elapsed = Date.now() - this.lastActivity;
    if (elapsed >= SILENCE_LIMIT_MS) {
      this.callbacks.onLimit("silence");
      return;
    }
    if (elapsed >= SILENCE_WARNING_MS && !this.warning) {
      this.warning = true;
      this.callbacks.onWarning(true);
    }
    const next = this.warning ? SILENCE_LIMIT_MS : SILENCE_WARNING_MS;
    this.silenceTimer = setTimeout(() => this.checkSilence(), Math.min(250, next - elapsed));
  }

  dispose() {
    clearTimeout(this.silenceTimer);
    clearTimeout(this.durationTimer);
  }
}
