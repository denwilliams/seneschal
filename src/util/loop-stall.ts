import { monitorEventLoopDelay } from "node:perf_hooks";
import { logger } from "./log.ts";

/** A stall this long delays every Slack call, console request and session at once. */
export const STALL_WARN_MS = 1_000;
const CHECK_MS = 10_000;

/** What the loop did since the last check, in milliseconds. */
export interface LoopSample { max: number; p99: number; mean: number }

export function stallWarning(sample: LoopSample, windowMs = CHECK_MS, thresholdMs = STALL_WARN_MS): string | undefined {
  if (!(sample.max >= thresholdMs)) return undefined;
  return `event loop stalled: longest block ${Math.round(sample.max)} ms in the last ${Math.round(windowMs / 1000)} s ` +
    `(p99 ${Math.round(sample.p99)} ms, mean ${Math.round(sample.mean)} ms). Slack calls, console requests and sessions all waited for it.`;
}

/**
 * Warn when something holds the main thread: synchronous child processes,
 * large synchronous reads or CPU-bound work. Timeouts elsewhere in the log
 * (Slack Web API, Socket Mode pongs) that line up with these warnings were
 * caused here, not by the network.
 */
export function watchEventLoop(warn: (message: string) => void = (message) => logger.warn(message)): () => void {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const timer = setInterval(() => {
    const ms = (ns: number) => ns / 1e6;
    const message = stallWarning({ max: ms(histogram.max), p99: ms(histogram.percentile(99)), mean: ms(histogram.mean) });
    histogram.reset();
    if (message) warn(message);
  }, CHECK_MS);
  timer.unref();
  return () => { clearInterval(timer); histogram.disable(); };
}
