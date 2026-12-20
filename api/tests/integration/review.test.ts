import type express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import {
  ALLOWED_HUMAN,
  ALLOWED_MACHINE,
  API_PREFIX,
  buildTestApp,
  dynamo,
  OTHER_ALLOWED_MACHINE,
  resetFakes,
  scheduler,
  ses,
  UNLISTED_HUMAN,
  UNLISTED_MACHINE,
} from "../helpers/buildTestApp.ts";
import { createReview, validRequest } from "../helpers/requests.ts";
import { bearer, humanToken, machineToken } from "../helpers/tokens.ts";

let app: express.Application;

beforeAll(() => {
  app = buildTestApp();
});

beforeEach(() => {
  resetFakes();
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe("status", () => {
  test("GET /api/status is unauthenticated", async () => {
    const response = await request(app).get(`${API_PREFIX}/status`);
    expect(response.statusCode).toBe(200);
    expect(response.body).toEqual({ status: "ok" });
  });
});

describe("authentication", () => {
  test("rejects a missing token", async () => {
    const response = await request(app)
      .post(`${API_PREFIX}/review`)
      .send(validRequest());
    expect(response.statusCode).toBe(401);
  });

  test("rejects a token signed by an untrusted key", async () => {
    const token = await machineToken(ALLOWED_MACHINE, { untrustedKey: true });
    const response = await request(app)
      .post(`${API_PREFIX}/review`)
      .set("Authorization", bearer(token))
      .send(validRequest());
    expect(response.statusCode).toBe(401);
  });

  test("rejects a trusted key used with an algorithm the issuer doesn't allow", async () => {
    // The RS256 key is in the JWKS (it signs human tokens), so only the
    // machine issuer's ["ES384"] pin rejects this.
    const token = await machineToken(ALLOWED_MACHINE, {
      disallowedAlgorithm: true,
    });
    const response = await request(app)
      .post(`${API_PREFIX}/review`)
      .set("Authorization", bearer(token))
      .send(validRequest());
    expect(response.statusCode).toBe(401);
  });

  test("rejects a human token signed with a disallowed algorithm", async () => {
    const token = await humanToken(ALLOWED_HUMAN, {
      disallowedAlgorithm: true,
    });
    const response = await request(app)
      .get(`${API_PREFIX}/review/anything`)
      .set("Authorization", bearer(token));
    expect(response.statusCode).toBe(401);
  });

  test("rejects an expired token", async () => {
    const token = await machineToken(ALLOWED_MACHINE, {
      expiresIn: Math.floor(Date.now() / 1000) - 60,
    });
    const response = await request(app)
      .post(`${API_PREFIX}/review`)
      .set("Authorization", bearer(token))
      .send(validRequest());
    expect(response.statusCode).toBe(401);
  });

  test("rejects a human token whose token_use isn't id", async () => {
    const token = await humanToken(ALLOWED_HUMAN, {
      claims: { token_use: "access" },
    });
    const response = await request(app)
      .get(`${API_PREFIX}/review/anything`)
      .set("Authorization", bearer(token));
    expect(response.statusCode).toBe(401);
  });

  test("rejects garbage", async () => {
    const response = await request(app)
      .get(`${API_PREFIX}/review/anything`)
      .set("Authorization", "Bearer not-a-jwt");
    expect(response.statusCode).toBe(401);
  });
});

describe("POST /api/review", () => {
  test("creates a review, schedules expiry and emails reviewers", async () => {
    const before = Date.now();
    const response = await createReview(validRequest());

    expect(response.statusCode).toBe(201);
    const { review_id, status, url } = response.body;
    expect(status).toBe("PENDING");
    expect(url).toBe(`https://review.example.com/review/${review_id}`);

    const item = dynamo.items.get(review_id);
    expect(item).toMatchObject({
      pk: review_id,
      status: "PENDING",
      source_principal_id: ALLOWED_MACHINE,
      context: { type: "STEP_FUNCTION", task_token: "secret-task-token" },
    });
    expect(item).not.toHaveProperty("idempotency_key");

    // Default expiry is 7 days; TTL is 90 days after that.
    const expiresAt = Date.parse(item?.expires_at);
    expect(expiresAt - before).toBeGreaterThanOrEqual(7 * DAY_MS - 1000);
    expect(expiresAt - before).toBeLessThanOrEqual(7 * DAY_MS + 5000);
    expect(item?.ttl).toBe(Math.floor(expiresAt / 1000) + 90 * 24 * 60 * 60);

    expect(scheduler.sent).toHaveLength(1);
    expect(scheduler.sent[0]).toMatchObject({
      Name: review_id,
      GroupName: "test-human-review",
      ActionAfterCompletion: "DELETE",
      ScheduleExpressionTimezone: "UTC",
      Target: { Input: JSON.stringify({ review_id }) },
    });
    expect(scheduler.sent[0].ScheduleExpression).toBe(
      `at(${new Date(expiresAt).toISOString().slice(0, 19)})`,
    );

    expect(ses.sent).toHaveLength(1);
    const email = ses.sent[0];
    expect(email.Destination.ToAddresses).toEqual([ALLOWED_HUMAN]);
    expect(email.Message.Subject.Data).toBe(
      "Review requested: Confirm the storybook text",
    );
    expect(email.Message.Body.Text.Data).toContain(url);
    expect(email.Message.Body).not.toHaveProperty("Html");
    // The payload never goes into the email.
    expect(email.Message.Body.Text.Data).not.toContain("Dragon Season");
  });

  test("is idempotent per principal and idempotency_key", async () => {
    const body = validRequest({ idempotency_key: "ord-98765" });

    const first = await createReview(body);
    const second = await createReview(body);

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.body.review_id).toBe(first.body.review_id);
    expect(dynamo.items.size).toBe(1);
    expect(ses.sent).toHaveLength(1);
    expect(scheduler.sent).toHaveLength(1);
  });

  test("the same idempotency_key from another principal is a different review", async () => {
    const body = validRequest({ idempotency_key: "ord-98765" });

    const mine = await createReview(body, ALLOWED_MACHINE);
    const theirs = await createReview(body, OTHER_ALLOWED_MACHINE);

    expect(theirs.statusCode).toBe(201);
    expect(theirs.body.review_id).not.toBe(mine.body.review_id);
  });

  test("honours an explicit expires_at", async () => {
    const expiresAt = new Date(Date.now() + 2 * DAY_MS).toISOString();
    const response = await createReview(
      validRequest({ expires_at: expiresAt }),
    );

    expect(response.statusCode).toBe(201);
    expect(dynamo.items.get(response.body.review_id)?.expires_at).toBe(
      expiresAt,
    );
  });

  test.each([
    ["in the past", -DAY_MS],
    ["more than a year out", 366 * DAY_MS],
  ])("rejects expires_at %s", async (_label, offsetMs) => {
    const expiresAt = new Date(Date.now() + offsetMs).toISOString();
    const response = await createReview(
      validRequest({ expires_at: expiresAt }),
    );
    expect(response.statusCode).toBe(400);
    expect(dynamo.items.size).toBe(0);
  });

  test("rejects notify addresses that aren't allowlisted", async () => {
    const response = await createReview(
      validRequest({ notify: [ALLOWED_HUMAN, UNLISTED_HUMAN] }),
    );
    expect(response.statusCode).toBe(400);
    expect(response.body.errors).toEqual([
      { path: "/notify", message: UNLISTED_HUMAN },
    ]);
    expect(ses.sent).toHaveLength(0);
  });

  test("matches notify addresses case-insensitively", async () => {
    const response = await createReview(
      validRequest({ notify: [ALLOWED_HUMAN.toUpperCase()] }),
    );
    expect(response.statusCode).toBe(201);
    expect(ses.sent[0].Destination.ToAddresses).toEqual([ALLOWED_HUMAN]);
  });

  test("rejects an invalid response_schema", async () => {
    const response = await createReview(
      validRequest({
        response_schema: {
          type: "object",
          properties: { title: { type: "not-a-type" } },
        },
      }),
    );
    expect(response.statusCode).toBe(400);
    expect(response.body.message).toBe("Invalid response_schema");
  });

  test("rejects a response_schema whose root isn't an object", async () => {
    const response = await createReview(
      validRequest({ response_schema: { type: "string" } }),
    );
    expect(response.statusCode).toBe(400);
  });

  test("rejects unknown fields and a wrong api_version", async () => {
    const response = await createReview(
      validRequest({ api_version: "2", surprise: true }),
    );
    expect(response.statusCode).toBe(400);
    expect(response.body.errors.length).toBeGreaterThanOrEqual(2);
  });

  test("rejects a non-string text payload", async () => {
    const response = await createReview(
      validRequest({ payload: { content_type: "text/plain", content: 42 } }),
    );
    expect(response.statusCode).toBe(400);
  });

  test("accepts a JSON payload", async () => {
    const response = await createReview(
      validRequest({
        payload: { content_type: "application/json", content: { a: [1, 2] } },
      }),
    );
    expect(response.statusCode).toBe(201);
  });

  test("rejects a review over the size limit", async () => {
    const response = await createReview(
      validRequest({
        payload: { content_type: "text/plain", content: "x".repeat(400_000) },
      }),
    );
    expect(response.statusCode).toBe(413);
    expect(dynamo.items.size).toBe(0);
  });

  test("forbids machines that aren't allowlisted", async () => {
    const response = await createReview(validRequest(), UNLISTED_MACHINE);
    expect(response.statusCode).toBe(403);
  });

  test("forbids humans, even allowlisted ones", async () => {
    const response = await request(app)
      .post(`${API_PREFIX}/review`)
      .set("Authorization", bearer(await humanToken(ALLOWED_HUMAN)))
      .send(validRequest());
    expect(response.statusCode).toBe(403);
  });

  test("marks the review ERROR when notification fails", async () => {
    ses.failWith = new Error("SES is down");
    const response = await createReview(
      validRequest({ idempotency_key: "will-fail" }),
    );

    expect(response.statusCode).toBe(502);
    expect(response.body.message).toBe(
      "Review was created but scheduling or notification failed",
    );
    const { review_id } = response.body;
    expect(dynamo.items.get(review_id)).toMatchObject({
      status: "ERROR",
      error_detail: expect.stringContaining("SES is down"),
    });

    // A retry returns the ERROR review rather than re-sending.
    ses.failWith = null;
    const retry = await createReview(
      validRequest({ idempotency_key: "will-fail" }),
    );
    expect(retry.statusCode).toBe(200);
    expect(retry.body).toMatchObject({ review_id, status: "ERROR" });
    expect(ses.sent).toHaveLength(0);
  });
});

describe("GET /api/review/:id", () => {
  test("returns the review to an allowlisted human, without context", async () => {
    const created = await createReview(validRequest());
    const response = await request(app)
      .get(`${API_PREFIX}/review/${created.body.review_id}`)
      .set("Authorization", bearer(await humanToken(ALLOWED_HUMAN)));

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      review_id: created.body.review_id,
      status: "PENDING",
      title: "Confirm the storybook text",
      payload: { content_type: "text/markdown", content: "# Dragon Season" },
    });
    expect(response.body).not.toHaveProperty("context");
    expect(response.body).not.toHaveProperty("pk");
    expect(response.body).not.toHaveProperty("ttl");
    expect(JSON.stringify(response.body)).not.toContain("secret-task-token");
  });

  test("returns the review to an allowlisted machine (polling)", async () => {
    const created = await createReview(validRequest());
    const response = await request(app)
      .get(`${API_PREFIX}/review/${created.body.review_id}`)
      .set("Authorization", bearer(await machineToken(ALLOWED_MACHINE)));
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toHaveProperty("context");
  });

  test("404s for an unknown review", async () => {
    const response = await request(app)
      .get(`${API_PREFIX}/review/00000000-0000-0000-0000-000000000000`)
      .set("Authorization", bearer(await humanToken(ALLOWED_HUMAN)));
    expect(response.statusCode).toBe(404);
  });

  test("forbids humans who aren't allowlisted", async () => {
    const created = await createReview(validRequest());
    const response = await request(app)
      .get(`${API_PREFIX}/review/${created.body.review_id}`)
      .set("Authorization", bearer(await humanToken(UNLISTED_HUMAN)));
    expect(response.statusCode).toBe(403);
  });
});
