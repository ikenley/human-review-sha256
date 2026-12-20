// Importing the env readers also runs the dotenv/NODE_ENV bootstrap in env.ts.
import { optionalEnv, requireEnv } from "./env.ts";

export type AppEnv = "local" | "test" | "dev" | "staging" | "prod";

export type SchedulerConfig = {
  /** EventBridge Scheduler group that holds one-time expiry schedules. */
  groupName: string;
  /** ARN of the expire handler the schedule invokes. */
  targetArn: string;
  /** Role EventBridge Scheduler assumes to invoke the target. */
  roleArn: string;
  /** SQS queue for expiry invocations that still fail after the scheduler's
   *  retries (default: 185 attempts over 24 hours). Alarm on its depth. */
  deadLetterArn: string;
};

/** Non-sensitive deployment configuration, read from env vars.
 *  Access control (issuers and allowlists) lives in AccessConfig instead. */
export class ConfigOptions {
  api: { prefix: string };
  app: { env: AppEnv; name: string; version: string };
  aws: { region: string };
  baseDomain: string | null;
  /** DynamoDB endpoint override, e.g. http://localhost:8000 for DynamoDB Local. */
  dynamoDbEndpoint: string | null;
  /** EventBridge bus for "Review Resolved" events (the core custom bus).
   *  null only when APP_ENV=local, where events are logged instead. */
  eventBusName: string | null;
  fromEmailAddress: string;
  logs: { level: string };
  nodeEnv: string;
  port: number;
  /** Origin the review links in emails point at, e.g. https://review.example.com */
  publicBaseUrl: string;
  reviewTableName: string;
  /** null only when APP_ENV=local, where expiry scheduling is logged instead. */
  scheduler: SchedulerConfig | null;
}

/** True when side effects that need real AWS resources (SES, Scheduler,
 *  EventBridge, Step Functions) should be logged instead of performed. */
export const isLocal = (config: ConfigOptions) => config.app.env === "local";

/** Get ConfigOptions from env vars.
 * (A function, to lazy-load and give bootstrap code time to inject env vars.)
 */
export const getConfigOptions = (): ConfigOptions => {
  const env = optionalEnv("APP_ENV", "local") as AppEnv;

  const scheduler: SchedulerConfig | null =
    env === "local"
      ? null
      : {
          groupName: requireEnv("SCHEDULER_GROUP_NAME"),
          targetArn: requireEnv("SCHEDULER_TARGET_ARN"),
          roleArn: requireEnv("SCHEDULER_ROLE_ARN"),
          deadLetterArn: requireEnv("SCHEDULER_DLQ_ARN"),
        };

  return {
    api: { prefix: "/api" },
    app: {
      env,
      name: optionalEnv("APP_NAME", "human-review-api"),
      version: optionalEnv("APP_VERSION", "0.0.0-local"),
    },
    aws: { region: requireEnv("AWS_REGION") },
    baseDomain: optionalEnv("BASE_DOMAIN") || null,
    dynamoDbEndpoint: optionalEnv("DYNAMODB_ENDPOINT") || null,
    eventBusName: env === "local" ? null : requireEnv("EVENT_BUS_NAME"),
    fromEmailAddress: requireEnv("FROM_EMAIL_ADDRESS"),
    logs: { level: optionalEnv("LOGS__LEVEL", "http") },
    nodeEnv: requireEnv("NODE_ENV"),
    port: parseInt(optionalEnv("PORT", "8090"), 10),
    publicBaseUrl: requireEnv("PUBLIC_BASE_URL").replace(/\/+$/, ""),
    reviewTableName: requireEnv("REVIEW_TABLE_NAME"),
    scheduler,
  };
};
