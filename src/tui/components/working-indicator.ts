import { truncateToWidth } from "../render";
import type { Component } from "../runtime";
import { type Clock, ElapsedTimer, formatWorkDuration } from "../utils/elapsed-timer";
import { type RetryActivityState, renderActivityLine, renderRetryActivityLine } from "./chrome";

type WorkingPhase = "idle" | "running" | "finishing";

export function formatWorkedSummary(elapsedSeconds: number): string {
  return `Worked for ${formatWorkDuration(elapsedSeconds)}`;
}

/** Transient whole-run Working / Retrying status row rendered above the layout divider. */
export class WorkingIndicator implements Component {
  private readonly timer: ElapsedTimer;
  private readonly now: Clock;
  private phase: WorkingPhase = "idle";
  private hidden = false;
  private retryStatus?: RetryActivityState;

  constructor(now: Clock = () => Date.now()) {
    this.now = now;
    this.timer = new ElapsedTimer(now);
  }

  get isActive(): boolean {
    return this.phase !== "idle";
  }

  hasActiveTimer(): boolean {
    return this.phase === "running" && this.timer.active;
  }

  start(): void {
    if (this.phase === "running") {
      return;
    }
    this.phase = "running";
    this.hidden = false;
    this.retryStatus = undefined;
    this.timer.start();
  }

  pause(): void {
    this.timer.stop();
  }

  resume(): void {
    if (this.phase === "running") {
      this.timer.resume();
    }
  }

  setHidden(hidden: boolean): void {
    this.hidden = hidden;
  }

  setRetry(retry: {
    readonly attempt: number;
    readonly maxRetries: number;
    readonly delayMs: number;
    readonly reason: string;
  }): void {
    this.retryStatus = {
      attempt: retry.attempt,
      maxRetries: retry.maxRetries,
      retryAtMs: this.now() + Math.max(0, retry.delayMs),
      reason: retry.reason,
    };
  }

  clearRetry(): void {
    this.retryStatus = undefined;
  }

  // Freezes elapsed time after agent_end while smooth-streamed text finishes
  // unfolding so the divider stays anchored until Worked replaces Working.
  beginFinishing(): number | undefined {
    if (this.phase !== "running") {
      return undefined;
    }
    this.timer.stop();
    this.retryStatus = undefined;
    this.hidden = false;
    this.phase = "finishing";
    return this.timer.elapsedSeconds();
  }

  stop(): number | undefined {
    if (this.phase === "idle") {
      return undefined;
    }
    this.timer.stop();
    const elapsedSeconds = this.timer.elapsedSeconds();
    this.phase = "idle";
    this.hidden = false;
    this.retryStatus = undefined;
    return elapsedSeconds;
  }

  render(width: number): string[] {
    if (this.phase === "idle" || this.hidden) {
      return [];
    }

    const elapsedSeconds = this.timer.elapsedSeconds();
    const timerActive = this.timer.active;
    const showActiveStyle = timerActive || this.phase === "finishing";
    const retryLine =
      timerActive && this.retryStatus
        ? renderRetryActivityLine(this.retryStatus, this.now(), {
            hint: "Esc to abort",
            animated: true,
          })
        : undefined;

    return [
      truncateToWidth(
        retryLine ??
          renderActivityLine("Working", {
            detail: elapsedSeconds >= 1 ? formatWorkDuration(elapsedSeconds) : undefined,
            hint: showActiveStyle ? "Esc to abort" : undefined,
            animated: showActiveStyle,
          }),
        width,
      ),
    ];
  }
}
