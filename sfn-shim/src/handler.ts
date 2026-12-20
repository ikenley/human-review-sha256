import { createHash } from "node:crypto";
import { SendTaskFailureCommand, type SFNClient } from "@aws-sdk/client-sfn";
import {
  type CreateReviewInput,
  HumanReviewApiError,
  type HumanReviewClient,
  HumanReviewTokenError,
} from "human-review-client";

/**
 * What the state machine sends, via
 * `arn:aws:states:::lambda:invoke.waitForTaskToken`:
 *
 *   "Payload": { "task_token.$": "$$.Task.Token", "review": { ... } }
 *
 * `review` is a create request without `idempotency_key` and `context`,
 * which the shim sets itself.
 */
export type ShimEvent = {
  task_token: string;
  review: Omit<CreateReviewInput, "idempotency_key" | "context">;
};

/** Errors the shim reports to Step Functions via SendTaskFailure, for the
 *  state's Retry and Catch rules to match on. */
export const ShimErrors = {
  /** The review was rejected (400/413) or the shim's input was malformed.
   *  Retrying won't help. */
  InvalidRequest: "HumanReview.InvalidRequest",
  /** The shim can't get a token (STS), or isn't allowlisted (401/403). */
  Unauthorized: "HumanReview.Unauthorized",
  /** Anything else, after the client's retries: 5xx, network, or the review
   *  ended up in ERROR. A state-level Retry is reasonable. */
  CreateFailed: "HumanReview.CreateFailed",
} as const;

export type ShimResult =
  | { outcome: "CREATED" | "ALREADY_EXISTS"; review_id: string; url: string }
  | { outcome: "FAILED"; error: string };

export type ShimDeps = {
  client: Pick<HumanReviewClient, "createReview">;
  sfnClient: Pick<SFNClient, "send">;
  log?: (entry: Record<string, unknown>) => void;
};

const MAX_CAUSE_LENGTH = 32_768;

/**
 * One idempotency key per task token. Step Functions invokes the Lambda
 * asynchronously for `.waitForTaskToken`, and Lambda may retry or deliver an
 * async invocation twice; both carry the same token, so they map to one
 * review. A state-level Retry gets a new token and, correctly, a new review.
 * The token is hashed because it's a credential and keys are stored.
 */
export const idempotencyKeyFor = (taskToken: string) =>
  `sfn-${createHash("sha256").update(taskToken).digest("hex")}`;

class InvalidShimInput extends Error {}

/** Read first, on its own: once there's a token, every other problem can be
 *  reported to the state machine with SendTaskFailure. */
const readTaskToken = (event: unknown): string => {
  const token = (event as Partial<ShimEvent> | null)?.task_token;
  if (typeof token !== "string" || token === "") {
    // Without a token there's no task to fail; this is a wiring bug.
    throw new Error("Shim event has no task_token");
  }
  return token;
};

const readReview = (event: unknown): ShimEvent["review"] => {
  const review = (event as { review?: unknown }).review;
  if (!review || typeof review !== "object" || Array.isArray(review)) {
    throw new InvalidShimInput("Shim event has no review object");
  }
  for (const reserved of ["idempotency_key", "context"]) {
    if (reserved in review) {
      throw new InvalidShimInput(`review.${reserved} is set by the shim`);
    }
  }
  return review as ShimEvent["review"];
};

const classify = (error: unknown) => {
  if (error instanceof InvalidShimInput) {
    return { error: ShimErrors.InvalidRequest, cause: error.message };
  }
  if (error instanceof HumanReviewTokenError) {
    return { error: ShimErrors.Unauthorized, cause: error.message };
  }
  if (error instanceof HumanReviewApiError) {
    const cause = JSON.stringify({ status: error.status, body: error.body });
    if (error.status === 400 || error.status === 413) {
      return { error: ShimErrors.InvalidRequest, cause };
    }
    if (error.status === 401 || error.status === 403) {
      return { error: ShimErrors.Unauthorized, cause };
    }
    return { error: ShimErrors.CreateFailed, cause };
  }
  const e = error as { name?: string; message?: string };
  return {
    error: ShimErrors.CreateFailed,
    cause: `${e?.name ?? "Error"}: ${e?.message ?? String(error)}`,
  };
};

/**
 * Builds the handler around its dependencies, for tests.
 *
 * Because the invocation is asynchronous, nothing the handler returns or
 * throws reaches the state machine. So instead of throwing, it fails the task
 * itself with SendTaskFailure; otherwise the execution would wait until the
 * state's timeout. It only throws if it can't do that (no token, or
 * SendTaskFailure itself failed), leaving Lambda's async retries to try again.
 */
export const createShimHandler =
  ({
    client,
    sfnClient,
    log = (entry) => console.log(JSON.stringify(entry)),
  }: ShimDeps) =>
  async (event: unknown): Promise<ShimResult> => {
    const task_token = readTaskToken(event);
    try {
      const review = readReview(event);

      const result = await client.createReview({
        ...review,
        idempotency_key: idempotencyKeyFor(task_token),
        context: { type: "STEP_FUNCTION", task_token },
      });

      // A repeat delivery for a review whose create side effects failed:
      // no callback will ever come, so fail the task now.
      if (result.status === "ERROR") {
        throw new Error(`Review ${result.review_id} is in ERROR`);
      }

      // Any other status on a repeat (PENDING, or already decided) means
      // the first delivery succeeded and the callback is or was handled.
      const outcome = result.created ? "CREATED" : "ALREADY_EXISTS";
      log({
        level: "info",
        msg: "Review requested",
        outcome,
        review_id: result.review_id,
      });
      return { outcome, review_id: result.review_id, url: result.url };
    } catch (error) {
      const { error: name, cause } = classify(error);
      log({ level: "error", msg: "Failing task", error: name, cause });
      await sfnClient.send(
        new SendTaskFailureCommand({
          taskToken: task_token,
          error: name,
          cause: cause.slice(0, MAX_CAUSE_LENGTH),
        }),
      );
      return { outcome: "FAILED", error: name };
    }
  };
