import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { SESClient } from "@aws-sdk/client-ses";
import { SFNClient } from "@aws-sdk/client-sfn";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  type AwilixContainer,
  asClass,
  asFunction,
  asValue,
  createContainer,
  InjectionMode,
  type Resolver,
} from "awilix";
import AuthenticationMiddlewareProvider from "../auth/AuthenticationMiddlewareProvider.ts";
import AuthorizationMiddleware from "../auth/AuthorizationMiddleware.ts";
import IssuerRegistry from "../auth/IssuerRegistry.ts";
import JwtValidationService from "../auth/JwtValidationService.ts";
import ExpiryScheduler from "../components/review/ExpiryScheduler.ts";
import NotificationService from "../components/review/NotificationService.ts";
import ResolutionService from "../components/review/ResolutionService.ts";
import ReviewController from "../components/review/ReviewController.ts";
import ReviewEventPublisher from "../components/review/ReviewEventPublisher.ts";
import ReviewRepository from "../components/review/ReviewRepository.ts";
import ReviewService from "../components/review/ReviewService.ts";
import ReviewValidator from "../components/review/ReviewValidator.ts";
import StepFunctionsCallback from "../components/review/StepFunctionsCallback.ts";
import StatusController from "../components/status/StatusController.ts";
import type { AccessConfig } from "../config/AccessConfig.ts";
import { getConfigOptions } from "../config/index.ts";
import ExpressLoader from "../loaders/ExpressLoader.ts";
import LoggerInstance from "../loaders/logger.ts";
import RouteService from "../routes/RouteService.ts";
import LoggerProvider from "../utils/LoggerProvider.ts";
import type { ApiCradle } from "./Cradle.ts";
import { requestScopedOnly } from "./requestScopedOnly.ts";

/** Every key in ApiCradle must appear below, or this fails to compile. */
type ApiRegistrations = { [K in keyof ApiCradle]: Resolver<ApiCradle[K]> };

/**
 * Builds the root container for the HTTP API.
 *
 * `singleton` is app-lifetime, built once at boot; `scoped` is per request,
 * built against the child scope created by requestScopeMiddleware. With
 * `strict: true`, awilix refuses to let a singleton capture a scoped dependency.
 *
 * AccessConfig is passed in because the entrypoints load it asynchronously
 * (SSM in Lambda, a file locally) before the container exists.
 */
export const buildApiContainer = (
  accessConfig: AccessConfig,
): AwilixContainer<ApiCradle> => {
  const container = createContainer<ApiCradle>({
    injectionMode: InjectionMode.PROXY,
    strict: true,
  });

  const registrations: ApiRegistrations = {
    config: asValue(getConfigOptions()),
    accessConfig: asValue(accessConfig),
    logger: asValue(LoggerInstance),

    // Supplied by the request scope, never by the root container.
    requestId: asFunction(requestScopedOnly("requestId")).scoped(),
    principal: asFunction(requestScopedOnly("principal")).scoped(),

    dynamoDBDocumentClient: asFunction(({ config }: ApiCradle) =>
      DynamoDBDocumentClient.from(
        new DynamoDBClient(
          config.dynamoDbEndpoint ? { endpoint: config.dynamoDbEndpoint } : {},
        ),
        // Optional review fields are sparse: omit them rather than fail.
        { marshallOptions: { removeUndefinedValues: true } },
      ),
    ).singleton(),
    eventBridgeClient: asFunction(() => new EventBridgeClient()).singleton(),
    schedulerClient: asFunction(() => new SchedulerClient()).singleton(),
    sesClient: asFunction(() => new SESClient()).singleton(),
    sfnClient: asFunction(() => new SFNClient()).singleton(),

    // App-lifetime: JWKS caches and the Ajv instance outlive a request.
    issuerRegistry: asFunction(
      ({ accessConfig }: ApiCradle) => new IssuerRegistry(accessConfig.issuers),
    ).singleton(),
    reviewValidator: asFunction(() => new ReviewValidator()).singleton(),

    // Request-scoped: everything below reads the request id (via
    // LoggerProvider) or the principal.
    loggerProvider: asClass(LoggerProvider).scoped(),
    jwtValidationService: asClass(JwtValidationService).scoped(),
    reviewRepository: asClass(ReviewRepository).scoped(),
    notificationService: asClass(NotificationService).scoped(),
    expiryScheduler: asClass(ExpiryScheduler).scoped(),
    stepFunctionsCallback: asClass(StepFunctionsCallback).scoped(),
    reviewEventPublisher: asClass(ReviewEventPublisher).scoped(),
    resolutionService: asClass(ResolutionService).scoped(),
    reviewService: asClass(ReviewService).scoped(),

    // App-lifetime: these register Express routes once at boot and pull
    // request-scoped dependencies from res.locals.scope inside their handlers.
    authenticationMiddlewareProvider: asClass(
      AuthenticationMiddlewareProvider,
    ).singleton(),
    authorizationMiddleware: asClass(AuthorizationMiddleware).singleton(),
    reviewController: asClass(ReviewController).singleton(),
    statusController: asClass(StatusController).singleton(),
    routeService: asClass(RouteService).singleton(),
    expressLoader: asClass(ExpressLoader).singleton(),
  };

  container.register(registrations);
  return container;
};

export default buildApiContainer;
