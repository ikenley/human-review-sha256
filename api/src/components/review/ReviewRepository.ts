import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import type winston from "winston";
import type { ConfigOptions } from "../../config/index.ts";
import type { CoreCradle } from "../../container/Cradle.ts";
import type { Review, ReviewStatus } from "./Review.ts";

/** Days a resolved review is kept after expires_at before TTL deletes it. */
export const RETENTION_DAYS_AFTER_EXPIRY = 90;

/** The stored shape: `review_id` is the partition key `pk`, plus `ttl`. */
export type ReviewItem = Omit<Review, "review_id"> & {
  pk: string;
  ttl: number;
};

const isConditionalCheckFailed = (e: any) =>
  e?.name === "ConditionalCheckFailedException";

/** DynamoDB access for reviews. Single table, partition key only. */
export default class ReviewRepository {
  private logger: winston.Logger;
  protected config: ConfigOptions;
  protected dynamoDBDocumentClient: DynamoDBDocumentClient;

  constructor({ loggerProvider, config, dynamoDBDocumentClient }: CoreCradle) {
    this.config = config;
    this.dynamoDBDocumentClient = dynamoDBDocumentClient;
    this.logger = loggerProvider.provide("ReviewRepository");
  }

  /** Insert unless a review with this id exists.
   *  Returns the stored review and whether this call created it. */
  public async insertIfAbsent(
    review: Review,
  ): Promise<{ created: boolean; review: Review }> {
    try {
      await this.dynamoDBDocumentClient.send(
        new PutCommand({
          TableName: this.config.reviewTableName,
          Item: toItem(review),
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return { created: true, review };
    } catch (e) {
      if (!isConditionalCheckFailed(e)) {
        throw e;
      }
      const existing = await this.getById(review.review_id);
      if (!existing) {
        // Possible only if the item was deleted between the two calls.
        throw new Error(`Review ${review.review_id} vanished during insert`);
      }
      this.logger.info("Duplicate create; returning existing review", {
        review_id: review.review_id,
      });
      return { created: false, review: existing };
    }
  }

  public async getById(reviewId: string): Promise<Review | null> {
    const response = await this.dynamoDBDocumentClient.send(
      new GetCommand({
        TableName: this.config.reviewTableName,
        Key: { pk: reviewId },
        ConsistentRead: true,
      }),
    );
    return response.Item ? fromItem(response.Item as ReviewItem) : null;
  }

  /** Move a PENDING review to ERROR (a create side effect failed). */
  public async markError(reviewId: string, errorDetail: string) {
    return this.transition(reviewId, "PENDING", "ERROR", {
      error_detail: errorDetail,
    });
  }

  /**
   * Conditional status change: succeeds only if the review is currently in
   * `from`. This is the guard that makes double-confirm, confirm-vs-cancel and
   * confirm-vs-expire races safe: exactly one writer wins.
   *
   * Returns the updated review, or null if it wasn't in `from` (or doesn't
   * exist).
   */
  public async transition(
    reviewId: string,
    from: ReviewStatus,
    to: ReviewStatus,
    fields: Partial<Omit<Review, "review_id" | "status">> = {},
  ): Promise<Review | null> {
    const values: Record<string, unknown> = {
      ...fields,
      status: to,
      updated_on: new Date().toISOString(),
    };
    const names: Record<string, string> = { "#status": "status" };
    const attributeValues: Record<string, unknown> = { ":from": from };
    const sets = Object.entries(values)
      .filter(([, value]) => value !== undefined)
      .map(([key, value], i) => {
        names[`#f${i}`] = key;
        attributeValues[`:v${i}`] = value;
        return `#f${i} = :v${i}`;
      });

    try {
      const response = await this.dynamoDBDocumentClient.send(
        new UpdateCommand({
          TableName: this.config.reviewTableName,
          Key: { pk: reviewId },
          UpdateExpression: `SET ${sets.join(", ")}`,
          ConditionExpression: "#status = :from",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: attributeValues,
          ReturnValues: "ALL_NEW",
        }),
      );
      return fromItem(response.Attributes as ReviewItem);
    } catch (e) {
      if (isConditionalCheckFailed(e)) {
        return null;
      }
      throw e;
    }
  }
}

export const toItem = (review: Review): ReviewItem => {
  const { review_id, ...rest } = review;
  const expiresAtSeconds = Math.floor(Date.parse(review.expires_at) / 1000);
  return {
    ...rest,
    pk: review_id,
    ttl: expiresAtSeconds + RETENTION_DAYS_AFTER_EXPIRY * 24 * 60 * 60,
  };
};

export const fromItem = (item: ReviewItem): Review => {
  const { pk, ttl: _ttl, ...rest } = item;
  return { ...rest, review_id: pk };
};
