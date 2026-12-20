import {
  HumanReviewApiError,
  HumanReviewTimeoutError,
  HumanReviewTokenError,
} from "./errors.ts";
import type { TokenProvider } from "./stsTokenProvider.ts";
import {
  API_VERSION,
  type CreateReviewInput,
  type CreateReviewResult,
  type Review,
} from "./types.ts";

export type HumanReviewClientOptions = {
  /** The API root, including `/api`, e.g. https://review.example.com/api */
  baseUrl: string;
  /** Usually stsTokenProvider(). */
  getToken: TokenProvider;
  /** Attempts per call for retryable failures, including the first. Default 3. */
  maxAttempts?: number;
  /** First retry delay; doubles each attempt, with full jitter. Default 200. */
  baseDelayMs?: number;
  /** Per-attempt timeout. Default 10 000. */
  timeoutMs?: number;
  /** Override for tests. */
  fetch?: typeof fetch;
};

export type WaitOptions = {
  /** Poll interval. Default 10 000. */
  intervalMs?: number;
  /** Give up after this long. Default: wait until the review's expires_at. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** Gateway and throttling errors worth retrying. */
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * Client for callers of the HumanReview API (machine principals).
 *
 * Retries network errors and 429/5xx, but only for calls where a retry is
 * safe: GET, cancel (idempotent server-side), and create *with* an
 * idempotency_key. A create without a key is attempted once, since a retry
 * after a lost response would create a second review.
 */
export class HumanReviewClient {
  private readonly baseUrl: string;
  private readonly getToken: TokenProvider;
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly timeoutMs: number;
  private readonly fetch: typeof fetch;

  constructor(options: HumanReviewClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.getToken = options.getToken;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.baseDelayMs = options.baseDelayMs ?? 200;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetch = options.fetch ?? globalThis.fetch;
  }

  /** Create a review. With an idempotency_key, a repeat returns the existing
   *  review with `created: false`. */
  async createReview(input: CreateReviewInput): Promise<CreateReviewResult> {
    const { status, body } = await this.request<
      Omit<CreateReviewResult, "created">
    >(
      "POST",
      "/review",
      { api_version: API_VERSION, ...input },
      { retry: input.idempotency_key !== undefined },
    );
    return { ...body, created: status === 201 };
  }

  async getReview(reviewId: string): Promise<Review> {
    return (await this.request<Review>("GET", this.reviewPath(reviewId))).body;
  }

  /** Cancel a PENDING review you created. Cancelling twice is fine. */
  async cancelReview(reviewId: string, reason: string): Promise<Review> {
    const { body } = await this.request<Review>(
      "POST",
      `${this.reviewPath(reviewId)}/cancel`,
      { api_version: API_VERSION, reason },
    );
    return body;
  }

  /**
   * Polls until the review leaves PENDING, for sources without a push
   * callback. Resolves with the review in its final state (COMPLETED,
   * EXPIRED, CANCELLED or ERROR); check `status` and `decision`.
   */
  async waitForResolution(
    reviewId: string,
    { intervalMs = 10_000, timeoutMs, signal }: WaitOptions = {},
  ): Promise<Review> {
    const started = Date.now();
    for (;;) {
      const review = await this.getReview(reviewId);
      if (review.status !== "PENDING") {
        return review;
      }
      // By default, poll a little past expires_at: the expiry schedule
      // flips the status shortly after.
      const limit =
        timeoutMs ?? Date.parse(review.expires_at) - started + 5 * 60_000;
      if (Date.now() - started + intervalMs > limit) {
        throw new HumanReviewTimeoutError(reviewId, limit);
      }
      await sleep(intervalMs, signal);
    }
  }

  private reviewPath(reviewId: string) {
    return `/review/${encodeURIComponent(reviewId)}`;
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    { retry = true }: { retry?: boolean } = {},
  ): Promise<{ status: number; body: T }> {
    const attempts = retry ? this.maxAttempts : 1;
    let lastError: unknown;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) {
        const ceiling = this.baseDelayMs * 2 ** (attempt - 2);
        await sleep(Math.random() * ceiling);
      }

      // Outside the network try: a token failure is a credentials problem,
      // not a blip, so it isn't retried here.
      let token: string;
      try {
        token = await this.getToken();
      } catch (e) {
        throw new HumanReviewTokenError(e);
      }

      let response: Response;
      try {
        response = await this.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (e) {
        // Network failure or timeout: the request may or may not have landed.
        lastError = e;
        continue;
      }

      const text = await response.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : undefined;
      } catch {
        // Not JSON (e.g. a gateway error page); keep the text.
      }

      if (response.ok) {
        return { status: response.status, body: parsed as T };
      }
      lastError = new HumanReviewApiError(response.status, parsed);
      if (!RETRYABLE_STATUSES.has(response.status)) {
        break;
      }
    }
    throw lastError;
  }
}
