import { WebClient } from "@slack/web-api";

/**
 * The Slack client that posts a companion message. `chat.postMessage` is not idempotent, and the general client retries a
 * request whose answer was lost: if Slack had stored the first one, the retry posts it again before the harness hears of
 * any failure. This client sends each call once. It does not wait out a rate limit and try again either; that comes back
 * as an error, which is a clear "not posted". Nothing else uses it, so other Slack calls keep their retries.
 */
export function companionPostClient(token: string | undefined, options: { fetch?: typeof fetch } = {}): WebClient {
  return new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 20_000, ...(options.fetch ? { fetch: options.fetch } : {}) });
}
