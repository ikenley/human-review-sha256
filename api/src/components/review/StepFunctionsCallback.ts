import {
  SendTaskFailureCommand,
  SendTaskSuccessCommand,
  type SFNClient,
} from "@aws-sdk/client-sfn";
import type winston from "winston";
import { type ConfigOptions, isLocal } from "../../config/index.ts";
import type { CoreCradle } from "../../container/Cradle.ts";
import type { Review } from "./Review.ts";

/** What a waiting `.waitForTaskToken` state receives on success. A Choice
 *  state branches on `$.decision`. */
export type TaskOutput = {
  review_id: string;
  schema_version: string;
  decision: Review["decision"];
  response: Review["response"] | null;
  reason: Review["reason"] | null;
};

export const toTaskOutput = (review: Review): TaskOutput => ({
  review_id: review.review_id,
  schema_version: review.schema_version,
  decision: review.decision,
  response: review.response ?? null,
  reason: review.reason ?? null,
});

/** Step Functions limits task output to 256 KiB. */
export const MAX_TASK_OUTPUT_BYTES = 256 * 1024;

/**
 * The Step Functions push adapter.
 *
 * - COMPLETED (APPROVE or DENY) -> SendTaskSuccess. DENY is a business
 *   outcome, not a failure.
 * - EXPIRED -> SendTaskFailure with error "HumanReview.Expired".
 * - CANCELLED -> nothing: the source asked for it.
 */
export default class StepFunctionsCallback {
  private logger: winston.Logger;
  protected config: ConfigOptions;
  protected sfnClient: SFNClient;

  constructor({ loggerProvider, config, sfnClient }: CoreCradle) {
    this.config = config;
    this.sfnClient = sfnClient;
    this.logger = loggerProvider.provide("StepFunctionsCallback");
  }

  /** Calls back if this review and outcome need it. Throws if the call fails. */
  public async notify(review: Review) {
    if (review.context.type !== "STEP_FUNCTION") {
      return;
    }
    const taskToken = review.context.task_token;

    let command: SendTaskSuccessCommand | SendTaskFailureCommand;
    let send: () => Promise<unknown>;
    if (review.status === "COMPLETED") {
      const success = new SendTaskSuccessCommand({
        taskToken,
        output: JSON.stringify(toTaskOutput(review)),
      });
      command = success;
      send = () => this.sfnClient.send(success);
    } else if (review.status === "EXPIRED") {
      const failure = new SendTaskFailureCommand({
        taskToken,
        error: "HumanReview.Expired",
        cause: `Review ${review.review_id} expired at ${review.expires_at}`,
      });
      command = failure;
      send = () => this.sfnClient.send(failure);
    } else {
      return;
    }

    const logMeta = {
      review_id: review.review_id,
      command: command.constructor.name,
    };
    if (isLocal(this.config)) {
      this.logger.info("Local mode: Step Functions callback not sent", logMeta);
      return;
    }

    await send();
    this.logger.info("Step Functions callback sent", logMeta);
  }
}
