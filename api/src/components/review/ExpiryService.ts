import type winston from "winston";
import type { CoreCradle } from "../../container/Cradle.ts";
import type ResolutionService from "./ResolutionService.ts";
import type { Review } from "./Review.ts";
import type ReviewRepository from "./ReviewRepository.ts";

export type ExpireOutcome =
  /** This call moved the review to EXPIRED (it may since have moved to ERROR). */
  | "EXPIRED"
  /** Confirmed, cancelled or already expired first: nothing to do. */
  | "ALREADY_RESOLVED"
  /** No such review, e.g. deleted by TTL. Nothing to do. */
  | "NOT_FOUND";

export type ExpireResult = {
  review_id: string;
  outcome: ExpireOutcome;
  /** The review's status after this call, or null if it doesn't exist. */
  status: Review["status"] | null;
};

/**
 * Expires a review when its one-time schedule fires.
 *
 * Schedules are never deleted on confirm or cancel, so most firings for
 * resolved reviews are expected no-ops. The conditional PENDING -> EXPIRED
 * update makes the race with a concurrent confirm safe.
 *
 * The schedule is trusted as the clock: there is no check against expires_at,
 * because a schedule deletes itself after firing, so a refused early firing
 * would leave the review PENDING forever.
 */
export default class ExpiryService {
  private logger: winston.Logger;
  protected reviewRepository: ReviewRepository;
  protected resolutionService: ResolutionService;

  constructor({
    loggerProvider,
    reviewRepository,
    resolutionService,
  }: CoreCradle) {
    this.reviewRepository = reviewRepository;
    this.resolutionService = resolutionService;
    this.logger = loggerProvider.provide("ExpiryService");
  }

  /**
   * Infrastructure errors (e.g. DynamoDB unavailable) are thrown, so the
   * scheduler retries and eventually dead-letters. Callback and event
   * failures are not: ResolutionService records them as ERROR, and a retry
   * couldn't help because the review is no longer PENDING.
   */
  public async expire(reviewId: string): Promise<ExpireResult> {
    const review = await this.reviewRepository.getById(reviewId);
    if (!review) {
      this.logger.warn("Expiry fired for a missing review", {
        review_id: reviewId,
      });
      return { review_id: reviewId, outcome: "NOT_FOUND", status: null };
    }
    if (review.status !== "PENDING") {
      return this.alreadyResolved(review);
    }

    const expired = await this.reviewRepository.transition(
      reviewId,
      "PENDING",
      "EXPIRED",
    );
    if (!expired) {
      // A confirm or cancel landed between the read and the write.
      const current = await this.reviewRepository.getById(reviewId);
      return this.alreadyResolved(current ?? review);
    }

    this.logger.info("Review expired", {
      event: "review_expired",
      review_id: reviewId,
      task_type: expired.task_type,
      expires_at: expired.expires_at,
    });
    const resolved = await this.resolutionService.resolve(expired);
    return { review_id: reviewId, outcome: "EXPIRED", status: resolved.status };
  }

  private alreadyResolved(review: Review): ExpireResult {
    this.logger.info("Expiry fired for a resolved review; nothing to do", {
      review_id: review.review_id,
      status: review.status,
    });
    return {
      review_id: review.review_id,
      outcome: "ALREADY_RESOLVED",
      status: review.status,
    };
  }
}
