import type winston from "winston";
import type { CoreCradle } from "../../container/Cradle.ts";
import type { Review } from "./Review.ts";
import type ReviewEventPublisher from "./ReviewEventPublisher.ts";
import type ReviewRepository from "./ReviewRepository.ts";
import type StepFunctionsCallback from "./StepFunctionsCallback.ts";

const describeError = (e: any) =>
  `${e?.name ?? "Error"}: ${e?.message ?? String(e)}`;

/**
 * Runs after any transition out of PENDING (confirm, cancel, and later
 * expire), inline in the same request:
 *
 * 1. The push callback (Step Functions), if the source needs one.
 * 2. The "Review Resolved" event, carrying the final status.
 *
 * If either fails, the review moves to ERROR with error_detail. The human's
 * decision is kept, and the failure is logged with event "review_error" for
 * the CloudWatch alarm. The caller still gets a normal response: the decision
 * was recorded; delivering it is the part that failed.
 */
export default class ResolutionService {
  private logger: winston.Logger;
  protected reviewRepository: ReviewRepository;
  protected stepFunctionsCallback: StepFunctionsCallback;
  protected reviewEventPublisher: ReviewEventPublisher;

  constructor({
    loggerProvider,
    reviewRepository,
    stepFunctionsCallback,
    reviewEventPublisher,
  }: CoreCradle) {
    this.reviewRepository = reviewRepository;
    this.stepFunctionsCallback = stepFunctionsCallback;
    this.reviewEventPublisher = reviewEventPublisher;
    this.logger = loggerProvider.provide("ResolutionService");
  }

  /** Returns the review as it ends up (its original status, or ERROR). */
  public async resolve(review: Review): Promise<Review> {
    let current = review;

    try {
      await this.stepFunctionsCallback.notify(current);
    } catch (e) {
      current = await this.markError(
        current,
        `Callback failed: ${describeError(e)}`,
      );
    }

    // Published even when the callback failed, so pull and event-driven
    // consumers still learn the outcome (and see status ERROR).
    try {
      await this.reviewEventPublisher.publishResolved(current);
    } catch (e) {
      current = await this.markError(
        current,
        `Event publish failed: ${describeError(e)}`,
      );
    }

    this.logger.info("Review resolved", {
      event: "review_resolved",
      review_id: current.review_id,
      task_type: current.task_type,
      status: current.status,
      decision: current.decision,
    });
    return current;
  }

  private async markError(review: Review, detail: string): Promise<Review> {
    // A second failure appends to the first rather than replacing it.
    const errorDetail = review.error_detail
      ? `${review.error_detail}; ${detail}`
      : detail;

    this.logger.error("Review moved to ERROR", {
      event: "review_error",
      review_id: review.review_id,
      from_status: review.status,
      error_detail: errorDetail,
    });

    const updated = await this.reviewRepository.transition(
      review.review_id,
      review.status,
      "ERROR",
      { error_detail: errorDetail },
    );
    // null means someone else changed it first; report what we know.
    return updated ?? { ...review, status: "ERROR", error_detail: errorDetail };
  }
}
