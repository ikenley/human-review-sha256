import type { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import type { SchedulerClient } from "@aws-sdk/client-scheduler";
import type { SESClient } from "@aws-sdk/client-ses";
import type { SFNClient } from "@aws-sdk/client-sfn";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type winston from "winston";
import type AuthenticationMiddlewareProvider from "../auth/AuthenticationMiddlewareProvider.ts";
import type AuthorizationMiddleware from "../auth/AuthorizationMiddleware.ts";
import type IssuerRegistry from "../auth/IssuerRegistry.ts";
import type JwtValidationService from "../auth/JwtValidationService.ts";
import type { Principal } from "../auth/Principal.ts";
import type ExpiryScheduler from "../components/review/ExpiryScheduler.ts";
import type ExpiryService from "../components/review/ExpiryService.ts";
import type NotificationService from "../components/review/NotificationService.ts";
import type ResolutionService from "../components/review/ResolutionService.ts";
import type ReviewController from "../components/review/ReviewController.ts";
import type ReviewEventPublisher from "../components/review/ReviewEventPublisher.ts";
import type ReviewRepository from "../components/review/ReviewRepository.ts";
import type ReviewService from "../components/review/ReviewService.ts";
import type ReviewValidator from "../components/review/ReviewValidator.ts";
import type StepFunctionsCallback from "../components/review/StepFunctionsCallback.ts";
import type StatusController from "../components/status/StatusController.ts";
import type { AccessConfig } from "../config/AccessConfig.ts";
import type { ConfigOptions } from "../config/index.ts";
import type ExpressLoader from "../loaders/ExpressLoader.ts";
import type RouteService from "../routes/RouteService.ts";
import type LoggerProvider from "../utils/LoggerProvider.ts";

/**
 * The dependency injection cradle (awilix PROXY mode).
 *
 * A class declares the keys it needs by destructuring this object, and each
 * container's registration table is typed against the same interface, so a
 * missing registration is a compile error.
 *
 * Two entrypoints build two graphs. `CoreCradle` is what both need: storage
 * and resolution (callback + event). A class shared by both takes
 * `CoreCradle`, so either container can construct it.
 */

/** Shared by the HTTP API and the expire handler. */
export interface CoreCradle {
  config: ConfigOptions;
  logger: winston.Logger;

  /** Per request (API) or per invocation (expire). Only a scope supplies it. */
  requestId: string;

  dynamoDBDocumentClient: DynamoDBDocumentClient;
  eventBridgeClient: EventBridgeClient;
  sfnClient: SFNClient;

  loggerProvider: LoggerProvider;
  reviewRepository: ReviewRepository;
  stepFunctionsCallback: StepFunctionsCallback;
  reviewEventPublisher: ReviewEventPublisher;
  resolutionService: ResolutionService;
  expiryService: ExpiryService;
}

/** The HTTP API graph: auth, create-time side effects, and Express wiring. */
export interface ApiCradle extends CoreCradle {
  accessConfig: AccessConfig;

  /** Request-scoped. Registered by the authentication middleware. */
  principal: Principal;

  schedulerClient: SchedulerClient;
  sesClient: SESClient;

  issuerRegistry: IssuerRegistry;
  reviewValidator: ReviewValidator;

  jwtValidationService: JwtValidationService;
  notificationService: NotificationService;
  expiryScheduler: ExpiryScheduler;
  reviewService: ReviewService;

  authenticationMiddlewareProvider: AuthenticationMiddlewareProvider;
  authorizationMiddleware: AuthorizationMiddleware;
  reviewController: ReviewController;
  statusController: StatusController;
  routeService: RouteService;
  expressLoader: ExpressLoader;
}

/** The expire handler graph: core only. */
export type ExpireCradle = CoreCradle;
