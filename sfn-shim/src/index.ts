import { SFNClient } from "@aws-sdk/client-sfn";
import { HumanReviewClient, stsTokenProvider } from "human-review-client";
import { createShimHandler } from "./handler.ts";

const requireEnv = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
};

/**
 * Lambda entrypoint. Env:
 * - HUMAN_REVIEW_API_URL: API root including /api, e.g. https://review.example.com/api
 * - HUMAN_REVIEW_AUDIENCE: token audience the API trusts (default "human-review")
 *
 * Built once per cold start; the token provider caches across invocations.
 */
export const handler = createShimHandler({
  client: new HumanReviewClient({
    baseUrl: requireEnv("HUMAN_REVIEW_API_URL"),
    getToken: stsTokenProvider({
      audience: process.env.HUMAN_REVIEW_AUDIENCE || "human-review",
    }),
  }),
  sfnClient: new SFNClient({}),
});
