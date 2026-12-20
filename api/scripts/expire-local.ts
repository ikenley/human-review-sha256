/**
 * Runs the expire handler against your local environment, standing in for
 * the EventBridge Scheduler schedule (which doesn't exist locally).
 *
 *   npm run expire-local -- <review_id>
 *
 * Uses ../.env like `npm run dev`. With APP_ENV=local the Step Functions
 * callback and event are logged instead of sent.
 */
import { randomUUID } from "node:crypto";
import buildExpireContainer from "../src/container/buildExpireContainer.ts";
import { createExpireHandler } from "../src/index-expire-lambda.ts";

const reviewId = process.argv[2];
if (!reviewId) {
  console.error("Usage: npm run expire-local -- <review_id>");
  process.exit(1);
}

const handler = createExpireHandler(buildExpireContainer());
const result = await handler(
  { review_id: reviewId },
  { awsRequestId: `local-${randomUUID()}` },
);
console.log(JSON.stringify(result, null, 2));
