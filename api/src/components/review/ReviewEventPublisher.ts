import {
  type EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import type winston from "winston";
import type { ConfigOptions } from "../../config/index.ts";
import type { CoreCradle } from "../../container/Cradle.ts";
import type { Review } from "./Review.ts";

export const EVENT_SOURCE = "human-review";
export const EVENT_DETAIL_TYPE = "Review Resolved";

/** The event detail. Deliberately excludes response, reason and payload:
 *  subscribers filter on these fields, then GET the review for the rest. */
export type ReviewResolvedDetail = {
  review_id: string;
  task_type: string;
  schema_version: string;
  status: Review["status"];
  decision: Review["decision"] | null;
  source_principal_id: string;
};

export const toEventDetail = (review: Review): ReviewResolvedDetail => ({
  review_id: review.review_id,
  task_type: review.task_type,
  schema_version: review.schema_version,
  status: review.status,
  decision: review.decision ?? null,
  source_principal_id: review.source_principal_id,
});

/** Publishes "Review Resolved" to the core custom event bus. */
export default class ReviewEventPublisher {
  private logger: winston.Logger;
  protected config: ConfigOptions;
  protected eventBridgeClient: EventBridgeClient;

  constructor({ loggerProvider, config, eventBridgeClient }: CoreCradle) {
    this.config = config;
    this.eventBridgeClient = eventBridgeClient;
    this.logger = loggerProvider.provide("ReviewEventPublisher");
  }

  /** Throws if the event wasn't accepted. */
  public async publishResolved(review: Review) {
    const detail = toEventDetail(review);
    if (!this.config.eventBusName) {
      this.logger.info("Local mode: event not published", { detail });
      return;
    }

    const response = await this.eventBridgeClient.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: this.config.eventBusName,
            Source: EVENT_SOURCE,
            DetailType: EVENT_DETAIL_TYPE,
            Detail: JSON.stringify(detail),
          },
        ],
      }),
    );

    // PutEvents reports per-entry failures in the body, not as an exception.
    const failed = response.FailedEntryCount ?? 0;
    if (failed > 0) {
      const entry = response.Entries?.[0];
      throw new Error(
        `PutEvents rejected the event: ${entry?.ErrorCode ?? "unknown"} ${entry?.ErrorMessage ?? ""}`.trim(),
      );
    }
  }
}
