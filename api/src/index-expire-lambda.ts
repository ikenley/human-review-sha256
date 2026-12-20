import { type AwilixContainer, asValue } from "awilix";
import type { Context } from "aws-lambda";
import type { ExpireEvent } from "./components/review/ExpiryScheduler.ts";
import type { ExpireResult } from "./components/review/ExpiryService.ts";
import buildExpireContainer from "./container/buildExpireContainer.ts";
import type { ExpireCradle } from "./container/Cradle.ts";

const isExpireEvent = (event: unknown): event is ExpireEvent =>
  typeof event === "object" &&
  event !== null &&
  typeof (event as ExpireEvent).review_id === "string" &&
  (event as ExpireEvent).review_id.length > 0;

/**
 * Builds the handler around a container, so tests can supply one with fake
 * AWS clients. Each invocation gets its own scope, with the Lambda request id
 * as the log correlation id.
 */
export const createExpireHandler =
  (container: AwilixContainer<ExpireCradle>) =>
  async (event: unknown, context: Pick<Context, "awsRequestId">) => {
    if (!isExpireEvent(event)) {
      // Schedules are created only by ExpiryScheduler, so this is a bug.
      // Thrown so it surfaces in Lambda errors and the scheduler's DLQ.
      throw new Error(
        `Invalid expire event: ${JSON.stringify(event)?.slice(0, 500)}`,
      );
    }

    const scope = container.createScope();
    scope.register({ requestId: asValue(context.awsRequestId) });
    const result: ExpireResult = await scope.cradle.expiryService.expire(
      event.review_id,
    );
    return result;
  };

let instance: ReturnType<typeof createExpireHandler> | null = null;

/**
 * Lambda entrypoint, invoked by the one-time EventBridge Scheduler schedule
 * created with each review. Same image as the API, with the image command
 * overridden to `dist/index-expire-lambda.handler`.
 */
export const handler = (event: unknown, context: Context) => {
  instance ??= createExpireHandler(buildExpireContainer());
  return instance(event, context);
};

export default handler;
