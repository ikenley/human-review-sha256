import { asValue } from "awilix";
import express from "express";
import IssuerRegistry from "../../src/auth/IssuerRegistry.ts";
import {
  type AccessConfig,
  parseAccessConfig,
} from "../../src/config/AccessConfig.ts";
import buildApiContainer from "../../src/container/buildApiContainer.ts";
import buildExpireContainer from "../../src/container/buildExpireContainer.ts";
import { createExpireHandler } from "../../src/index-expire-lambda.ts";
import { FakeDynamoDb, RecordingClient } from "./fakes.ts";
import { localJwks, TRUSTED_ISSUERS } from "./tokens.ts";

export const API_PREFIX = "/api";

export const ALLOWED_MACHINE =
  "arn:aws:iam::000000000000:role/test-storybook-lambda";
export const OTHER_ALLOWED_MACHINE =
  "arn:aws:iam::000000000000:role/test-other-lambda";
export const UNLISTED_MACHINE =
  "arn:aws:iam::000000000000:role/test-stranger-lambda";
export const ALLOWED_HUMAN = "approver@example.com";
export const OTHER_ALLOWED_HUMAN = "second.approver@example.com";
export const UNLISTED_HUMAN = "stranger@example.com";

export const accessConfig: AccessConfig = parseAccessConfig({
  issuers: TRUSTED_ISSUERS,
  allowed_machine_principals: [ALLOWED_MACHINE, OTHER_ALLOWED_MACHINE],
  allowed_human_emails: [ALLOWED_HUMAN, OTHER_ALLOWED_HUMAN],
});

export const dynamo = new FakeDynamoDb();
export const ses = new RecordingClient();
export const scheduler = new RecordingClient();
export const sfn = new RecordingClient();
export const eventBridge = new RecordingClient();

export const resetFakes = () => {
  dynamo.reset();
  ses.reset();
  scheduler.reset();
  sfn.reset();
  eventBridge.reset();
};

let app: express.Application | null = null;

/**
 * Boots the real Express app through the real DI container, replacing only
 * the outbound AWS clients and the JWKS source.
 *
 * Call at most once per module registry (Vitest gives each test file its
 * own): controllers register onto module-level Router() singletons.
 */
export const buildTestApp = () => {
  if (app) return app;

  const container = buildApiContainer(accessConfig);
  container.register({
    issuerRegistry: asValue(
      new IssuerRegistry(TRUSTED_ISSUERS, () => localJwks),
    ),
    dynamoDBDocumentClient: asValue(dynamo as any),
    sesClient: asValue(ses as any),
    schedulerClient: asValue(scheduler as any),
    sfnClient: asValue(sfn as any),
    eventBridgeClient: asValue(eventBridge as any),
  });

  app = express();
  container.cradle.expressLoader.load(app, container);
  return app;
};

/**
 * The real expire handler on the real expire container, sharing the same fake
 * AWS clients as buildTestApp(), so a test can create a review over HTTP and
 * then expire it.
 */
export const buildTestExpireHandler = () => {
  const container = buildExpireContainer();
  container.register({
    dynamoDBDocumentClient: asValue(dynamo as any),
    sfnClient: asValue(sfn as any),
    eventBridgeClient: asValue(eventBridge as any),
  });
  return createExpireHandler(container);
};
