import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import {
  type CreateReviewInput,
  HumanReviewApiError,
  HumanReviewClient,
} from "../../../client/src/index.ts";
import {
  ALLOWED_MACHINE,
  buildTestApp,
  resetFakes,
  sfn,
} from "../helpers/buildTestApp.ts";
import { approve, confirmReview, validRequest } from "../helpers/requests.ts";
import { machineToken } from "../helpers/tokens.ts";

/**
 * The real client (client/) against the real API over HTTP, with only AWS
 * faked. Catches drift between the client's copy of the wire types and the
 * API's behaviour.
 */
let server: Server;
let client: HumanReviewClient;

beforeAll(async () => {
  server = buildTestApp().listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  client = new HumanReviewClient({
    baseUrl: `http://127.0.0.1:${port}/api`,
    getToken: () => machineToken(ALLOWED_MACHINE),
    baseDelayMs: 0,
  });
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  resetFakes();
});

const input = (overrides: Partial<CreateReviewInput> = {}) => {
  const { api_version: _version, ...rest } = validRequest();
  return { ...(rest as CreateReviewInput), ...overrides };
};

describe("client contract", () => {
  test("create, get, then resolve via confirm", async () => {
    const created = await client.createReview(input({ idempotency_key: "c1" }));
    expect(created).toMatchObject({ created: true, status: "PENDING" });
    expect(created.url).toContain(created.review_id);

    const again = await client.createReview(input({ idempotency_key: "c1" }));
    expect(again).toMatchObject({
      created: false,
      review_id: created.review_id,
    });

    const review = await client.getReview(created.review_id);
    expect(review).toMatchObject({
      review_id: created.review_id,
      status: "PENDING",
      source_principal_id: ALLOWED_MACHINE,
    });
    expect(review).not.toHaveProperty("context");

    await confirmReview(created.review_id, approve({ title: "Dragon Season" }));
    const resolved = await client.waitForResolution(created.review_id, {
      intervalMs: 1,
    });
    expect(resolved).toMatchObject({
      status: "COMPLETED",
      decision: "APPROVE",
    });
    expect(sfn.commands).toEqual(["SendTaskSuccessCommand"]);
  });

  test("cancel", async () => {
    const { review_id } = await client.createReview(input());
    const cancelled = await client.cancelReview(review_id, "Execution aborted");
    expect(cancelled).toMatchObject({
      status: "CANCELLED",
      reason: "Execution aborted",
    });
  });

  test("validation errors surface as HumanReviewApiError with details", async () => {
    const error = await client
      .createReview(input({ notify: ["stranger@example.com"] }))
      .catch((e) => e);

    expect(error).toBeInstanceOf(HumanReviewApiError);
    expect(error.status).toBe(400);
    expect(error.body).toMatchObject({
      errors: [{ path: "/notify", message: "stranger@example.com" }],
    });
  });
});
