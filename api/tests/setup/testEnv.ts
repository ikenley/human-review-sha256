/**
 * Hermetic environment for the test suite.
 *
 * Runs as a Vitest `setupFiles` entry, before any test module (and therefore
 * before src/config/env.ts calls dotenv). dotenv doesn't overwrite keys that
 * are already set, so a repo-root .env can't leak real values into tests.
 */
const testEnv: Record<string, string> = {
  APP_ENV: "test",
  APP_NAME: "human-review-api-test",
  APP_VERSION: "0.0.0-test",
  AWS_REGION: "us-east-1",
  BASE_DOMAIN: "",
  DYNAMODB_ENDPOINT: "",
  EVENT_BUS_NAME: "test-bus",
  FROM_EMAIL_ADDRESS: "noreply@example.com",
  LOGS__LEVEL: "error",
  PORT: "8090",
  PUBLIC_BASE_URL: "https://review.example.com",
  REVIEW_TABLE_NAME: "test-human-review",
  SCHEDULER_GROUP_NAME: "test-human-review",
  SCHEDULER_TARGET_ARN:
    "arn:aws:lambda:us-east-1:000000000000:function:test-expire",
  SCHEDULER_ROLE_ARN: "arn:aws:iam::000000000000:role/test-scheduler",
  SCHEDULER_DLQ_ARN: "arn:aws:sqs:us-east-1:000000000000:test-expire-dlq",
  CONFIG_SSM_PARAM_NAME: "/test/human-review/config",
  HUMAN_REVIEW_CONFIG_FILE: "/nonexistent/config.json",
};

for (const [key, value] of Object.entries(testEnv)) {
  process.env[key] = value;
}

// Every outbound client is faked, but pin fake credentials anyway so that a
// missed fake fails loudly instead of reaching a real account.
process.env.AWS_ACCESS_KEY_ID = "test";
process.env.AWS_SECRET_ACCESS_KEY = "test";
process.env.AWS_SESSION_TOKEN = "test";
