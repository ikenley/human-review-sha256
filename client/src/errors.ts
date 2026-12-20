/** A non-2xx response from the HumanReview API. */
export class HumanReviewApiError extends Error {
  /** HTTP status. */
  readonly status: number;
  /** Parsed JSON body (usually `{ message, errors?, ... }`), or the raw text. */
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    const message =
      typeof body === "object" && body !== null && "message" in body
        ? String((body as { message: unknown }).message)
        : `HTTP ${status}`;
    super(`HumanReview API ${status}: ${message}`);
    this.name = "HumanReviewApiError";
    this.status = status;
    this.body = body;
  }
}

/** The TokenProvider failed (e.g. STS AccessDenied, or outbound identity
 *  federation isn't enabled). The original error is `cause`. */
export class HumanReviewTokenError extends Error {
  constructor(cause: unknown) {
    const e = cause as { name?: string; message?: string };
    super(
      `Couldn't get a HumanReview token: ${e?.name ?? "Error"}: ${e?.message ?? String(cause)}`,
      { cause },
    );
    this.name = "HumanReviewTokenError";
  }
}

/** waitForResolution gave up before the review left PENDING. */
export class HumanReviewTimeoutError extends Error {
  readonly reviewId: string;

  constructor(reviewId: string, timeoutMs: number) {
    super(`Review ${reviewId} was still PENDING after ${timeoutMs} ms`);
    this.name = "HumanReviewTimeoutError";
    this.reviewId = reviewId;
  }
}
