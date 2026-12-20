import request from "supertest";
import {
  ALLOWED_HUMAN,
  ALLOWED_MACHINE,
  API_PREFIX,
  buildTestApp,
} from "./buildTestApp.ts";
import { bearer, humanToken, machineToken } from "./tokens.ts";

export const TASK_TOKEN = "secret-task-token";

export const validRequest = (overrides: Record<string, unknown> = {}) => ({
  api_version: "1",
  task_type: "REVIEW_STORYBOOK_TEXT",
  schema_version: "1",
  title: "Confirm the storybook text",
  description: "Confirm or edit the following poem",
  notify: [ALLOWED_HUMAN],
  payload: { content_type: "text/markdown", content: "# Dragon Season" },
  response_schema: {
    type: "object",
    properties: {
      title: { type: "string", title: "Title", default: "Dragon Season" },
      lines: {
        type: "array",
        default: ["Spring", "Summer", "Fall", "Winter"],
        items: { type: "string" },
      },
    },
    required: ["title"],
  },
  context: { type: "STEP_FUNCTION", task_token: TASK_TOKEN },
  ...overrides,
});

export const createReview = async (
  body: unknown,
  principal: string = ALLOWED_MACHINE,
) =>
  request(buildTestApp())
    .post(`${API_PREFIX}/review`)
    .set("Authorization", bearer(await machineToken(principal)))
    .send(body as object);

export const confirmReview = async (
  reviewId: string,
  body: unknown,
  email: string = ALLOWED_HUMAN,
) =>
  request(buildTestApp())
    .post(`${API_PREFIX}/review/${reviewId}/confirm`)
    .set("Authorization", bearer(await humanToken(email)))
    .send(body as object);

export const cancelReview = async (
  reviewId: string,
  body: unknown,
  principal: string = ALLOWED_MACHINE,
) =>
  request(buildTestApp())
    .post(`${API_PREFIX}/review/${reviewId}/cancel`)
    .set("Authorization", bearer(await machineToken(principal)))
    .send(body as object);

export const approve = (response: Record<string, unknown>) => ({
  api_version: "1",
  decision: "APPROVE",
  response,
});

export const deny = (reason: string) => ({
  api_version: "1",
  decision: "DENY",
  reason,
});
