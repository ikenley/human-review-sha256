import {
  CreateScheduleCommand,
  type SchedulerClient,
} from "@aws-sdk/client-scheduler";
import type winston from "winston";
import type { ConfigOptions } from "../../config/index.ts";
import type { ApiCradle } from "../../container/Cradle.ts";
import type { Review } from "./Review.ts";

/** The Input each schedule passes to the expire handler. */
export type ExpireEvent = { review_id: string };

/** Formats an ISO timestamp for Scheduler's `at()`: UTC, no zone suffix, no
 *  fractional seconds. */
export const toAtExpression = (iso: string) =>
  `at(${new Date(iso).toISOString().slice(0, 19)})`;

/**
 * Creates the one-time EventBridge Scheduler schedule that expires a review.
 *
 * The schedule is named after the review and deletes itself after it fires.
 * It is never deleted on confirm or cancel: the expire handler's conditional
 * update (PENDING -> EXPIRED) makes a late firing a no-op.
 */
export default class ExpiryScheduler {
  private logger: winston.Logger;
  protected config: ConfigOptions;
  protected schedulerClient: SchedulerClient;

  constructor({ loggerProvider, config, schedulerClient }: ApiCradle) {
    this.config = config;
    this.schedulerClient = schedulerClient;
    this.logger = loggerProvider.provide("ExpiryScheduler");
  }

  public async scheduleExpiry(review: Review) {
    const { scheduler } = this.config;
    if (!scheduler) {
      this.logger.info("Local mode: expiry not scheduled", {
        review_id: review.review_id,
        expires_at: review.expires_at,
      });
      return;
    }

    try {
      await this.schedulerClient.send(
        new CreateScheduleCommand({
          Name: review.review_id,
          GroupName: scheduler.groupName,
          ScheduleExpression: toAtExpression(review.expires_at),
          ScheduleExpressionTimezone: "UTC",
          FlexibleTimeWindow: { Mode: "OFF" },
          ActionAfterCompletion: "DELETE",
          Target: {
            Arn: scheduler.targetArn,
            RoleArn: scheduler.roleArn,
            Input: JSON.stringify({
              review_id: review.review_id,
            } satisfies ExpireEvent),
            DeadLetterConfig: { Arn: scheduler.deadLetterArn },
          },
        }),
      );
    } catch (e: any) {
      // Already scheduled (e.g. a retried create): the existing one is correct.
      if (e?.name === "ConflictException") {
        return;
      }
      throw e;
    }
  }
}
