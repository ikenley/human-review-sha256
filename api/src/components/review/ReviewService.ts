import type winston from "winston";
import type { Principal } from "../../auth/Principal.ts";
import type { AccessConfig } from "../../config/AccessConfig.ts";
import type { ApiCradle } from "../../container/Cradle.ts";
import HttpException, {
  badRequest,
  forbidden,
  notFound,
} from "../../middleware/HttpException.ts";
import type ExpiryScheduler from "./ExpiryScheduler.ts";
import type NotificationService from "./NotificationService.ts";
import type ResolutionService from "./ResolutionService.ts";
import {
  API_VERSION,
  type CreateReviewResponse,
  type PublicReview,
  type Review,
  toPublicReview,
} from "./Review.ts";
import type ReviewRepository from "./ReviewRepository.ts";
import type ReviewValidator from "./ReviewValidator.ts";
import { buildReviewId } from "./reviewId.ts";
import {
  MAX_TASK_OUTPUT_BYTES,
  toTaskOutput,
} from "./StepFunctionsCallback.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_EXPIRY_MS = 7 * DAY_MS;
/** Matches the longest a Step Functions Standard execution can run. */
export const MAX_EXPIRY_MS = 365 * DAY_MS;
/** Stay comfortably under DynamoDB's 400 KB item limit. */
export const MAX_ITEM_BYTES = 350 * 1024;

const byteLength = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

/** 409 for a review that has already left PENDING (or has run out of time),
 *  saying who decided and when, for "Already decided by X". */
const conflict = (review: Review, message?: string) => {
  const defaultMessage: Record<Review["status"], string> = {
    PENDING: "This review has expired",
    COMPLETED: `Already decided by ${review.confirmation_email ?? "another reviewer"}`,
    EXPIRED: "This review has expired",
    CANCELLED: "This review was cancelled",
    ERROR: review.decision
      ? `Already decided by ${review.confirmation_email ?? "another reviewer"}`
      : "This review is in an error state",
  };
  return new HttpException(409, message ?? defaultMessage[review.status], {
    status: review.status,
    decision: review.decision ?? null,
    confirmation_email: review.confirmation_email ?? null,
    confirmation_timestamp: review.confirmation_timestamp ?? null,
  });
};

export type CreateReviewResult = {
  created: boolean;
  body: CreateReviewResponse;
};

export default class ReviewService {
  private logger: winston.Logger;
  protected accessConfig: AccessConfig;
  protected reviewRepository: ReviewRepository;
  protected reviewValidator: ReviewValidator;
  protected notificationService: NotificationService;
  protected expiryScheduler: ExpiryScheduler;
  protected resolutionService: ResolutionService;

  constructor({
    loggerProvider,
    accessConfig,
    reviewRepository,
    reviewValidator,
    notificationService,
    expiryScheduler,
    resolutionService,
  }: ApiCradle) {
    this.accessConfig = accessConfig;
    this.reviewRepository = reviewRepository;
    this.reviewValidator = reviewValidator;
    this.notificationService = notificationService;
    this.expiryScheduler = expiryScheduler;
    this.resolutionService = resolutionService;
    this.logger = loggerProvider.provide("ReviewService");
  }

  /**
   * Create a review, schedule its expiry and email the reviewers.
   *
   * Idempotent per (principal, idempotency_key): a duplicate returns the
   * existing review without repeating side effects. If a side effect fails
   * after the insert, the review is marked ERROR (so it can't be confirmed
   * without its expiry or with nobody notified) and the call fails with 502.
   */
  public async create(
    body: unknown,
    principal: Principal,
  ): Promise<CreateReviewResult> {
    const request = this.reviewValidator.parseCreateRequest(body);

    const notify = request.notify.map((e) => e.toLowerCase());
    const notAllowed = notify.filter(
      (e) => !this.accessConfig.allowed_human_emails.includes(e),
    );
    if (notAllowed.length > 0) {
      throw badRequest("notify contains addresses that are not allowlisted", {
        errors: notAllowed.map((e) => ({ path: "/notify", message: e })),
      });
    }

    const now = new Date();
    const expiresAt = this.resolveExpiresAt(now, request.expires_at);
    const nowIso = now.toISOString();

    const review: Review = {
      review_id: buildReviewId(principal.id, request.idempotency_key),
      api_version: API_VERSION,
      schema_version: request.schema_version,
      task_type: request.task_type,
      status: "PENDING",
      created_on: nowIso,
      updated_on: nowIso,
      expires_at: expiresAt.toISOString(),
      idempotency_key: request.idempotency_key,
      source_principal_id: principal.id,
      notify,
      title: request.title,
      description: request.description,
      payload: request.payload,
      response_schema: request.response_schema,
      ui_schema: request.ui_schema,
      context: request.context ?? { type: "NONE" },
    };

    const size = byteLength(review);
    if (size > MAX_ITEM_BYTES) {
      throw new HttpException(413, "Review is too large", {
        bytes: size,
        max_bytes: MAX_ITEM_BYTES,
      });
    }

    const result = await this.reviewRepository.insertIfAbsent(review);
    const stored = result.review;

    if (result.created) {
      this.logger.info("Review created", {
        event: "review_created",
        review_id: stored.review_id,
        task_type: stored.task_type,
        source_principal_id: stored.source_principal_id,
      });
      await this.runCreateSideEffects(stored);
    }

    return {
      created: result.created,
      body: {
        review_id: stored.review_id,
        status: stored.status,
        url: this.notificationService.reviewUrl(stored.review_id),
      },
    };
  }

  /** Load a review for display or polling. Never includes `context`. */
  public async get(reviewId: string): Promise<PublicReview> {
    const review = await this.reviewRepository.getById(reviewId);
    if (!review) {
      throw notFound("Review not found");
    }
    return toPublicReview(review);
  }

  /**
   * Record a human's decision, then call back and publish the event.
   *
   * Returns 409 if the review has already left PENDING (including a lost race
   * with another reviewer, a cancel or the expiry) or its expires_at has
   * passed but the expiry schedule hasn't fired yet.
   */
  public async confirm(
    reviewId: string,
    body: unknown,
    principal: Principal,
  ): Promise<PublicReview> {
    const request = this.reviewValidator.parseConfirmRequest(body);

    const review = await this.reviewRepository.getById(reviewId);
    if (!review) {
      throw notFound("Review not found");
    }
    if (review.status !== "PENDING") {
      throw conflict(review);
    }
    if (Date.parse(review.expires_at) <= Date.now()) {
      throw conflict(review, "This review has expired");
    }

    if (request.decision === "APPROVE") {
      const errors = this.reviewValidator.validateResponse(
        review.response_schema,
        request.response,
      );
      if (errors.length > 0) {
        throw badRequest("Response does not match response_schema", {
          errors,
        });
      }
    }

    const now = new Date().toISOString();
    const fields: Partial<Review> = {
      decision: request.decision,
      response: request.decision === "APPROVE" ? request.response : undefined,
      reason: request.decision === "DENY" ? request.reason : undefined,
      confirmation_principal_id: principal.id,
      confirmation_email: principal.email ?? undefined,
      confirmation_timestamp: now,
    };

    const prospective: Review = { ...review, ...fields, status: "COMPLETED" };
    if (byteLength(prospective) > MAX_ITEM_BYTES) {
      throw new HttpException(413, "Response is too large");
    }
    if (
      review.context.type === "STEP_FUNCTION" &&
      byteLength(toTaskOutput(prospective)) > MAX_TASK_OUTPUT_BYTES
    ) {
      throw new HttpException(
        413,
        "Response is too large to return to Step Functions",
      );
    }

    const completed = await this.reviewRepository.transition(
      reviewId,
      "PENDING",
      "COMPLETED",
      fields,
    );
    if (!completed) {
      // Lost a race: show the winner.
      const current = await this.reviewRepository.getById(reviewId);
      throw conflict(current ?? review);
    }

    this.logger.info("Review confirmed", {
      event: "review_confirmed",
      review_id: reviewId,
      decision: request.decision,
      confirmation_principal_id: principal.id,
    });
    return toPublicReview(await this.resolutionService.resolve(completed));
  }

  /**
   * Cancel a PENDING review. Only the principal that created it may cancel.
   * Idempotent: cancelling a CANCELLED review returns it unchanged. There is
   * no Step Functions callback (the source asked for the cancel), but the
   * event is published.
   */
  public async cancel(
    reviewId: string,
    body: unknown,
    principal: Principal,
  ): Promise<PublicReview> {
    const request = this.reviewValidator.parseCancelRequest(body);

    const review = await this.reviewRepository.getById(reviewId);
    if (!review) {
      throw notFound("Review not found");
    }
    if (review.source_principal_id !== principal.id) {
      throw forbidden();
    }
    if (review.status === "CANCELLED") {
      return toPublicReview(review);
    }
    if (review.status !== "PENDING") {
      throw conflict(review);
    }

    const cancelled = await this.reviewRepository.transition(
      reviewId,
      "PENDING",
      "CANCELLED",
      { reason: request.reason },
    );
    if (!cancelled) {
      const current = await this.reviewRepository.getById(reviewId);
      if (current?.status === "CANCELLED") {
        return toPublicReview(current);
      }
      throw conflict(current ?? review);
    }

    this.logger.info("Review cancelled", {
      event: "review_cancelled",
      review_id: reviewId,
    });
    return toPublicReview(await this.resolutionService.resolve(cancelled));
  }

  private resolveExpiresAt(now: Date, requested?: string) {
    if (requested === undefined) {
      return new Date(now.getTime() + DEFAULT_EXPIRY_MS);
    }
    const expiresAt = new Date(requested);
    const deltaMs = expiresAt.getTime() - now.getTime();
    if (deltaMs <= 0) {
      throw badRequest("expires_at must be in the future");
    }
    if (deltaMs > MAX_EXPIRY_MS) {
      throw badRequest("expires_at must be at most 1 year from now");
    }
    return expiresAt;
  }

  private async runCreateSideEffects(review: Review) {
    try {
      await this.expiryScheduler.scheduleExpiry(review);
      await this.notificationService.notifyReviewers(review);
    } catch (e: any) {
      const detail = `Create side effect failed: ${e?.name ?? "Error"}: ${e?.message ?? e}`;
      // Logged at error level with a stable event name for the CloudWatch alarm.
      this.logger.error("Review moved to ERROR", {
        event: "review_error",
        review_id: review.review_id,
        error_detail: detail,
      });
      await this.reviewRepository.markError(review.review_id, detail);
      throw new HttpException(
        502,
        "Review was created but scheduling or notification failed",
        { review_id: review.review_id, status: "ERROR" },
      );
    }
  }
}
