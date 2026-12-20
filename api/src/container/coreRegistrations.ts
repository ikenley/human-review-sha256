import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { SFNClient } from "@aws-sdk/client-sfn";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { asClass, asFunction, asValue, type Resolver } from "awilix";
import ExpiryService from "../components/review/ExpiryService.ts";
import ResolutionService from "../components/review/ResolutionService.ts";
import ReviewEventPublisher from "../components/review/ReviewEventPublisher.ts";
import ReviewRepository from "../components/review/ReviewRepository.ts";
import StepFunctionsCallback from "../components/review/StepFunctionsCallback.ts";
import { getConfigOptions } from "../config/index.ts";
import LoggerInstance from "../loaders/logger.ts";
import LoggerProvider from "../utils/LoggerProvider.ts";
import type { CoreCradle } from "./Cradle.ts";
import { requestScopedOnly } from "./requestScopedOnly.ts";

/** A registration for every key of a cradle, or it fails to compile. */
export type Registrations<C> = { [K in keyof C]: Resolver<C[K]> };

/**
 * Registrations shared by both containers.
 *
 * `singleton` is container-lifetime (a warm Lambda's lifetime); `scoped` is
 * per request in the API and per invocation in the expire handler. Everything
 * scoped reads the request id, directly or via LoggerProvider.
 */
export const coreRegistrations = (): Registrations<CoreCradle> => ({
  config: asValue(getConfigOptions()),
  logger: asValue(LoggerInstance),

  // Supplied by the scope, never by the root container.
  requestId: asFunction(requestScopedOnly("requestId")).scoped(),

  dynamoDBDocumentClient: asFunction(({ config }: CoreCradle) =>
    DynamoDBDocumentClient.from(
      new DynamoDBClient(
        config.dynamoDbEndpoint ? { endpoint: config.dynamoDbEndpoint } : {},
      ),
      // Optional review fields are sparse: omit them rather than fail.
      { marshallOptions: { removeUndefinedValues: true } },
    ),
  ).singleton(),
  eventBridgeClient: asFunction(() => new EventBridgeClient()).singleton(),
  sfnClient: asFunction(() => new SFNClient()).singleton(),

  loggerProvider: asClass(LoggerProvider).scoped(),
  reviewRepository: asClass(ReviewRepository).scoped(),
  stepFunctionsCallback: asClass(StepFunctionsCallback).scoped(),
  reviewEventPublisher: asClass(ReviewEventPublisher).scoped(),
  resolutionService: asClass(ResolutionService).scoped(),
  expiryService: asClass(ExpiryService).scoped(),
});
