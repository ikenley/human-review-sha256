import {
  HumanReviewApiError,
  HumanReviewTokenError,
} from "human-review-client";
import { describe, expect, test } from "vitest";
import {
  createShimHandler,
  idempotencyKeyFor,
  ShimErrors,
  type ShimEvent,
} from "../src/handler.ts";

const TOKEN = "AAAAKgAAAAIAAAAAAAAAAa1b2c3d4e5f6==";

const review: ShimEvent["review"] = {
  task_type: "REVIEW_STORYBOOK_TEXT",
  schema_version: "1",
  title: "Confirm the storybook text",
  description: "Confirm or edit the following poem",
  notify: ["approver@example.com"],
  payload: { content_type: "text/markdown", content: "# Dragon Season" },
  response_schema: { type: "object" },
};

type CreateOutcome = Record<string, unknown> | Error;

/** Fake client and SFN client, recording what the handler sends. */
const setup = (createOutcome: CreateOutcome = {}, sfnError?: Error) => {
  const creates: any[] = [];
  const failures: any[] = [];
  const logs: any[] = [];
  const handler = createShimHandler({
    client: {
      createReview: async (input) => {
        creates.push(input);
        if (createOutcome instanceof Error) throw createOutcome;
        return {
          created: true,
          review_id: "r1",
          status: "PENDING",
          url: "https://review.example.com/review/r1",
          ...createOutcome,
        } as any;
      },
    },
    sfnClient: {
      send: async (command: any) => {
        if (sfnError) throw sfnError;
        failures.push(command.input);
        return {};
      },
    } as any,
    log: (entry) => logs.push(entry),
  });
  return { handler, creates, failures, logs };
};

describe("sfn shim", () => {
  test("creates the review with the task token as callback context", async () => {
    const { handler, creates, failures } = setup();
    const result = await handler({ task_token: TOKEN, review });

    expect(result).toEqual({
      outcome: "CREATED",
      review_id: "r1",
      url: "https://review.example.com/review/r1",
    });
    expect(creates).toEqual([
      {
        ...review,
        idempotency_key: idempotencyKeyFor(TOKEN),
        context: { type: "STEP_FUNCTION", task_token: TOKEN },
      },
    ]);
    expect(failures).toHaveLength(0);
  });

  test("the idempotency key is stable per token and doesn't leak it", () => {
    const key = idempotencyKeyFor(TOKEN);
    expect(key).toBe(idempotencyKeyFor(TOKEN));
    expect(key).not.toBe(idempotencyKeyFor(`${TOKEN}x`));
    expect(key).toMatch(/^sfn-[0-9a-f]{64}$/);
    expect(key).not.toContain(TOKEN);
  });

  test.each(["PENDING", "COMPLETED", "EXPIRED"])(
    "a repeat delivery of a %s review is a no-op",
    async (status) => {
      const { handler, failures } = setup({ created: false, status });
      const result = await handler({ task_token: TOKEN, review });
      expect(result.outcome).toBe("ALREADY_EXISTS");
      expect(failures).toHaveLength(0);
    },
  );

  test("a review in ERROR fails the task", async () => {
    const { handler, failures } = setup({ created: false, status: "ERROR" });
    const result = await handler({ task_token: TOKEN, review });

    expect(result).toEqual({
      outcome: "FAILED",
      error: ShimErrors.CreateFailed,
    });
    expect(failures).toEqual([
      {
        taskToken: TOKEN,
        error: "HumanReview.CreateFailed",
        cause: "Error: Review r1 is in ERROR",
      },
    ]);
  });

  test.each([
    [400, ShimErrors.InvalidRequest],
    [413, ShimErrors.InvalidRequest],
    [401, ShimErrors.Unauthorized],
    [403, ShimErrors.Unauthorized],
    [500, ShimErrors.CreateFailed],
    [503, ShimErrors.CreateFailed],
  ])("an API %i fails the task with %s", async (status, error) => {
    const body = {
      message: "nope",
      errors: [{ path: "/notify", message: "x" }],
    };
    const { handler, failures } = setup(new HumanReviewApiError(status, body));

    const result = await handler({ task_token: TOKEN, review });

    expect(result).toEqual({ outcome: "FAILED", error });
    expect(failures[0]).toMatchObject({ taskToken: TOKEN, error });
    expect(JSON.parse(failures[0].cause)).toEqual({ status, body });
  });

  test("a token failure fails the task as Unauthorized", async () => {
    const { handler, failures } = setup(
      new HumanReviewTokenError(
        Object.assign(new Error("not authorized"), { name: "AccessDenied" }),
      ),
    );
    await handler({ task_token: TOKEN, review });
    expect(failures[0]).toMatchObject({
      error: ShimErrors.Unauthorized,
      cause: "Couldn't get a HumanReview token: AccessDenied: not authorized",
    });
  });

  test("a network failure fails the task", async () => {
    const { handler, failures } = setup(new TypeError("fetch failed"));
    await handler({ task_token: TOKEN, review });
    expect(failures[0]).toMatchObject({
      error: ShimErrors.CreateFailed,
      cause: "TypeError: fetch failed",
    });
  });

  test.each([
    ["no review", { task_token: TOKEN }],
    ["review is an array", { task_token: TOKEN, review: [] }],
    [
      "review sets idempotency_key",
      { task_token: TOKEN, review: { ...review, idempotency_key: "k" } },
    ],
    [
      "review sets context",
      { task_token: TOKEN, review: { ...review, context: { type: "NONE" } } },
    ],
  ])(
    "fails the task when %s, without calling the API",
    async (_label, event) => {
      const { handler, creates, failures } = setup();
      const result = await handler(event);

      expect(result).toEqual({
        outcome: "FAILED",
        error: ShimErrors.InvalidRequest,
      });
      expect(failures[0].error).toBe(ShimErrors.InvalidRequest);
      expect(creates).toHaveLength(0);
    },
  );

  test.each([
    ["null", null],
    ["no task_token", { review }],
    ["an empty task_token", { task_token: "", review }],
  ])("throws on %s: there's no task to fail", async (_label, event) => {
    const { handler, failures } = setup();
    await expect(handler(event)).rejects.toThrow("no task_token");
    expect(failures).toHaveLength(0);
  });

  test("throws if SendTaskFailure fails, so Lambda retries", async () => {
    const { handler } = setup(
      new HumanReviewApiError(503, {}),
      new Error("ThrottlingException"),
    );
    await expect(handler({ task_token: TOKEN, review })).rejects.toThrow(
      "ThrottlingException",
    );
  });

  test("never logs the task token", async () => {
    const { handler, logs } = setup(
      new HumanReviewApiError(400, { message: "bad" }),
    );
    await handler({ task_token: TOKEN, review });
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });
});
