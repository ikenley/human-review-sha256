import { describe, expect, test } from "vitest";
import {
  type CreateReviewInput,
  HumanReviewApiError,
  HumanReviewClient,
  HumanReviewTimeoutError,
  HumanReviewTokenError,
} from "../src/index.ts";

type Step = { status: number; body?: unknown } | Error;

/** A fetch that replays scripted responses and records each request. */
const scriptedFetch = (...steps: Step[]) => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const step = steps.shift();
    if (!step) throw new Error("scriptedFetch: no more steps");
    if (step instanceof Error) throw step;
    return new Response(
      step.body === undefined ? null : JSON.stringify(step.body),
      { status: step.status },
    );
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
};

const clientWith = (fetch: typeof globalThis.fetch) =>
  new HumanReviewClient({
    baseUrl: "https://review.example.com/api/",
    getToken: async () => "test-token",
    baseDelayMs: 0,
    fetch,
  });

const input = (
  overrides: Partial<CreateReviewInput> = {},
): CreateReviewInput => ({
  task_type: "T",
  schema_version: "1",
  title: "t",
  description: "d",
  notify: ["approver@example.com"],
  payload: { content_type: "text/plain", content: "hi" },
  response_schema: { type: "object" },
  ...overrides,
});

const created = {
  review_id: "r1",
  status: "PENDING",
  url: "https://x/review/r1",
};

describe("createReview", () => {
  test("posts with api_version and a bearer token; 201 means created", async () => {
    const { fetch, calls } = scriptedFetch({ status: 201, body: created });
    const result = await clientWith(fetch).createReview(input());

    expect(result).toEqual({ ...created, created: true });
    expect(calls[0].url).toBe("https://review.example.com/api/review");
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.headers).toMatchObject({
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({
      api_version: "1",
      task_type: "T",
    });
  });

  test("200 means an existing review (idempotent repeat)", async () => {
    const { fetch } = scriptedFetch({ status: 200, body: created });
    const result = await clientWith(fetch).createReview(
      input({ idempotency_key: "k" }),
    );
    expect(result.created).toBe(false);
  });

  test("retries 5xx and network errors when there's an idempotency key", async () => {
    const { fetch, calls } = scriptedFetch(
      { status: 503, body: { message: "busy" } },
      new TypeError("fetch failed"),
      { status: 201, body: created },
    );
    const result = await clientWith(fetch).createReview(
      input({ idempotency_key: "k" }),
    );
    expect(result.review_id).toBe("r1");
    expect(calls).toHaveLength(3);
  });

  test("doesn't retry without an idempotency key", async () => {
    const { fetch, calls } = scriptedFetch(new TypeError("fetch failed"));
    await expect(clientWith(fetch).createReview(input())).rejects.toThrow(
      "fetch failed",
    );
    expect(calls).toHaveLength(1);
  });

  test("doesn't retry 4xx, and exposes status and body", async () => {
    const body = {
      message: "Invalid review request",
      errors: [{ path: "/", message: "x" }],
    };
    const { fetch, calls } = scriptedFetch({ status: 400, body });

    const error = await clientWith(fetch)
      .createReview(input({ idempotency_key: "k" }))
      .catch((e) => e);

    expect(error).toBeInstanceOf(HumanReviewApiError);
    expect(error.status).toBe(400);
    expect(error.body).toEqual(body);
    expect(error.message).toBe("HumanReview API 400: Invalid review request");
    expect(calls).toHaveLength(1);
  });

  test("gives up after maxAttempts and throws the last error", async () => {
    const { fetch, calls } = scriptedFetch(
      { status: 502 },
      { status: 502 },
      { status: 504 },
    );
    const error = await clientWith(fetch)
      .createReview(input({ idempotency_key: "k" }))
      .catch((e) => e);
    expect(error.status).toBe(504);
    expect(calls).toHaveLength(3);
  });
});

describe("token failures", () => {
  test("are wrapped and not retried", async () => {
    const { fetch, calls } = scriptedFetch();
    let attempts = 0;
    const client = new HumanReviewClient({
      baseUrl: "https://review.example.com/api",
      getToken: async () => {
        attempts += 1;
        throw Object.assign(new Error("not authorized"), {
          name: "AccessDenied",
        });
      },
      baseDelayMs: 0,
      fetch,
    });

    const error = await client.getReview("r1").catch((e) => e);

    expect(error).toBeInstanceOf(HumanReviewTokenError);
    expect(error.message).toBe(
      "Couldn't get a HumanReview token: AccessDenied: not authorized",
    );
    expect(error.cause.name).toBe("AccessDenied");
    expect(attempts).toBe(1);
    expect(calls).toHaveLength(0);
  });
});

describe("getReview and cancelReview", () => {
  test("GET encodes the id", async () => {
    const { fetch, calls } = scriptedFetch({
      status: 200,
      body: { review_id: "a/b" },
    });
    await clientWith(fetch).getReview("a/b");
    expect(calls[0].url).toBe("https://review.example.com/api/review/a%2Fb");
    expect(calls[0].init.body).toBeUndefined();
  });

  test("cancel posts a reason and is retried", async () => {
    const { fetch, calls } = scriptedFetch(
      { status: 500 },
      { status: 200, body: { status: "CANCELLED" } },
    );
    const review = await clientWith(fetch).cancelReview("r1", "aborted");
    expect(review.status).toBe("CANCELLED");
    expect(calls[1].url).toBe(
      "https://review.example.com/api/review/r1/cancel",
    );
    expect(JSON.parse(String(calls[1].init.body))).toEqual({
      api_version: "1",
      reason: "aborted",
    });
  });
});

describe("waitForResolution", () => {
  const future = new Date(Date.now() + 60_000).toISOString();

  test("polls until the review leaves PENDING", async () => {
    const { fetch, calls } = scriptedFetch(
      { status: 200, body: { status: "PENDING", expires_at: future } },
      { status: 200, body: { status: "PENDING", expires_at: future } },
      { status: 200, body: { status: "COMPLETED", decision: "DENY" } },
    );
    const review = await clientWith(fetch).waitForResolution("r1", {
      intervalMs: 1,
    });
    expect(review).toMatchObject({ status: "COMPLETED", decision: "DENY" });
    expect(calls).toHaveLength(3);
  });

  test("times out", async () => {
    const pending = {
      status: 200,
      body: { status: "PENDING", expires_at: future },
    };
    const { fetch } = scriptedFetch(pending, pending, pending, pending);
    await expect(
      clientWith(fetch).waitForResolution("r1", {
        intervalMs: 5,
        timeoutMs: 12,
      }),
    ).rejects.toBeInstanceOf(HumanReviewTimeoutError);
  });
});
