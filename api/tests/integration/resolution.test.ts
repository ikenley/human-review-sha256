import request from "supertest";
import { beforeEach, describe, expect, test } from "vitest";
import {
  ALLOWED_HUMAN,
  ALLOWED_MACHINE,
  API_PREFIX,
  buildTestApp,
  dynamo,
  eventBridge,
  OTHER_ALLOWED_HUMAN,
  OTHER_ALLOWED_MACHINE,
  resetFakes,
  sfn,
  UNLISTED_HUMAN,
} from "../helpers/buildTestApp.ts";
import { namedError } from "../helpers/fakes.ts";
import {
  approve,
  cancelReview,
  confirmReview,
  createReview,
  deny,
  TASK_TOKEN,
  validRequest,
} from "../helpers/requests.ts";
import { bearer, humanToken } from "../helpers/tokens.ts";

beforeEach(() => {
  resetFakes();
});

const newReview = async (overrides: Record<string, unknown> = {}) => {
  const response = await createReview(validRequest(overrides));
  expect(response.statusCode).toBe(201);
  return response.body.review_id as string;
};

const POEM = { title: "Dragon Season", lines: ["Spring", "Summer"] };

const publishedDetails = () =>
  eventBridge.sent.map((input) => {
    expect(input.Entries).toHaveLength(1);
    const [entry] = input.Entries;
    expect(entry).toMatchObject({
      EventBusName: "test-bus",
      Source: "human-review",
      DetailType: "Review Resolved",
    });
    return JSON.parse(entry.Detail);
  });

describe("POST /api/review/:id/confirm", () => {
  test("APPROVE records the decision, calls back and publishes", async () => {
    const id = await newReview();
    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      review_id: id,
      status: "COMPLETED",
      decision: "APPROVE",
      response: POEM,
      confirmation_email: ALLOWED_HUMAN,
      confirmation_principal_id: `user-${ALLOWED_HUMAN}`,
    });
    expect(response.body).not.toHaveProperty("context");
    expect(Date.parse(response.body.confirmation_timestamp)).not.toBeNaN();

    expect(dynamo.items.get(id)).toMatchObject({
      status: "COMPLETED",
      decision: "APPROVE",
      response: POEM,
    });
    expect(dynamo.items.get(id)).not.toHaveProperty("reason");

    expect(sfn.commands).toEqual(["SendTaskSuccessCommand"]);
    expect(sfn.sent[0].taskToken).toBe(TASK_TOKEN);
    expect(JSON.parse(sfn.sent[0].output)).toEqual({
      review_id: id,
      schema_version: "1",
      decision: "APPROVE",
      response: POEM,
      reason: null,
    });

    expect(publishedDetails()).toEqual([
      {
        review_id: id,
        task_type: "REVIEW_STORYBOOK_TEXT",
        schema_version: "1",
        status: "COMPLETED",
        decision: "APPROVE",
        source_principal_id: ALLOWED_MACHINE,
      },
    ]);
  });

  test("DENY records the reason and still sends task success", async () => {
    const id = await newReview();
    const response = await confirmReview(
      id,
      deny("The second stanza doesn't scan"),
    );

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      status: "COMPLETED",
      decision: "DENY",
      reason: "The second stanza doesn't scan",
    });
    expect(response.body).not.toHaveProperty("response");

    expect(sfn.commands).toEqual(["SendTaskSuccessCommand"]);
    expect(JSON.parse(sfn.sent[0].output)).toMatchObject({
      decision: "DENY",
      response: null,
      reason: "The second stanza doesn't scan",
    });
    expect(publishedDetails()[0]).toMatchObject({ decision: "DENY" });
  });

  test("rejects a response that doesn't match response_schema", async () => {
    const id = await newReview();
    const response = await confirmReview(id, approve({ lines: [1, 2] }));

    expect(response.statusCode).toBe(400);
    expect(response.body.message).toBe(
      "Response does not match response_schema",
    );
    const paths = response.body.errors.map((e: any) => e.path);
    expect(paths).toContain("/");
    expect(paths).toContain("/lines/0");
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
    expect(sfn.sent).toHaveLength(0);
    expect(eventBridge.sent).toHaveLength(0);
  });

  test.each([
    ["DENY without a reason", { api_version: "1", decision: "DENY" }],
    ["DENY with an empty reason", deny("")],
    ["APPROVE without a response", { api_version: "1", decision: "APPROVE" }],
    ["APPROVE with a reason", { ...approve(POEM), reason: "x" }],
    ["an unknown decision", { api_version: "1", decision: "MAYBE" }],
    ["a wrong api_version", { ...approve(POEM), api_version: "2" }],
  ])("rejects %s", async (_label, body) => {
    const id = await newReview();
    const response = await confirmReview(id, body);
    expect(response.statusCode).toBe(400);
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
  });

  test("a second confirm gets 409 naming who decided", async () => {
    const id = await newReview();
    await confirmReview(id, approve(POEM), ALLOWED_HUMAN);
    const second = await confirmReview(
      id,
      deny("too late"),
      OTHER_ALLOWED_HUMAN,
    );

    expect(second.statusCode).toBe(409);
    expect(second.body).toMatchObject({
      message: `Already decided by ${ALLOWED_HUMAN}`,
      status: "COMPLETED",
      decision: "APPROVE",
      confirmation_email: ALLOWED_HUMAN,
    });
    expect(dynamo.items.get(id)?.decision).toBe("APPROVE");
    expect(sfn.sent).toHaveLength(1);
  });

  test("losing a race shows the winner instead of overwriting", async () => {
    const id = await newReview();
    // Another reviewer's conditional update lands between our read and write.
    dynamo.beforeUpdate = (pk) => {
      Object.assign(dynamo.items.get(pk) ?? {}, {
        status: "COMPLETED",
        decision: "DENY",
        reason: "they were faster",
        confirmation_email: OTHER_ALLOWED_HUMAN,
      });
      dynamo.beforeUpdate = null;
    };

    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({
      message: `Already decided by ${OTHER_ALLOWED_HUMAN}`,
      decision: "DENY",
    });
    expect(dynamo.items.get(id)?.decision).toBe("DENY");
    expect(sfn.sent).toHaveLength(0);
  });

  test("409s once expires_at has passed, even before the schedule fires", async () => {
    const id = await newReview();
    const item = dynamo.items.get(id);
    if (item) item.expires_at = new Date(Date.now() - 1000).toISOString();

    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(409);
    expect(response.body.message).toBe("This review has expired");
    // Left for the expire handler, which owns the EXPIRED transition.
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
  });

  test("a failed callback keeps the decision and moves to ERROR", async () => {
    const id = await newReview();
    sfn.failWith = namedError("TaskTimedOut", "Task Timed Out");

    const response = await confirmReview(id, approve(POEM));

    // The decision was recorded; only delivery failed.
    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      status: "ERROR",
      decision: "APPROVE",
      response: POEM,
      error_detail: "Callback failed: TaskTimedOut: Task Timed Out",
    });
    expect(dynamo.items.get(id)?.status).toBe("ERROR");
    // The event still goes out, carrying ERROR.
    expect(publishedDetails()[0]).toMatchObject({
      status: "ERROR",
      decision: "APPROVE",
    });

    // And the review can't be decided again.
    const again = await confirmReview(id, deny("retry"));
    expect(again.statusCode).toBe(409);
    expect(again.body.message).toBe(`Already decided by ${ALLOWED_HUMAN}`);
  });

  test("a rejected event moves the review to ERROR", async () => {
    const id = await newReview();
    eventBridge.respondWith = {
      FailedEntryCount: 1,
      Entries: [{ ErrorCode: "InternalFailure", ErrorMessage: "boom" }],
    };

    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe("ERROR");
    expect(response.body.error_detail).toBe(
      "Event publish failed: Error: PutEvents rejected the event: InternalFailure boom",
    );
  });

  test("both failures are recorded", async () => {
    const id = await newReview();
    sfn.failWith = namedError("InvalidToken");
    eventBridge.failWith = namedError("ServiceUnavailable");

    const response = await confirmReview(id, approve(POEM));

    expect(response.body.status).toBe("ERROR");
    expect(response.body.error_detail).toBe(
      "Callback failed: InvalidToken: InvalidToken; Event publish failed: ServiceUnavailable: ServiceUnavailable",
    );
  });

  test("context NONE skips the callback but publishes", async () => {
    const id = await newReview({ context: { type: "NONE" } });
    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(200);
    expect(response.body.status).toBe("COMPLETED");
    expect(sfn.sent).toHaveLength(0);
    expect(eventBridge.sent).toHaveLength(1);
  });

  test("rejects a response too large to store", async () => {
    const id = await newReview();
    const response = await confirmReview(
      id,
      approve({ title: "x".repeat(360_000) }),
    );
    expect(response.statusCode).toBe(413);
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
  });

  test("rejects a response too large for Step Functions output", async () => {
    const id = await newReview();
    // Under the 350 KB item cap, over the 256 KiB task output cap.
    const response = await confirmReview(
      id,
      approve({ title: "x".repeat(270_000) }),
    );
    expect(response.statusCode).toBe(413);
    expect(response.body.message).toBe(
      "Response is too large to return to Step Functions",
    );
  });

  test("404s for an unknown review", async () => {
    const response = await confirmReview(
      "00000000-0000-0000-0000-000000000000",
      approve(POEM),
    );
    expect(response.statusCode).toBe(404);
  });

  test("forbids humans who aren't allowlisted", async () => {
    const id = await newReview();
    const response = await confirmReview(id, approve(POEM), UNLISTED_HUMAN);
    expect(response.statusCode).toBe(403);
  });
});

describe("POST /api/review/:id/cancel", () => {
  test("the creator can cancel: no callback, event published", async () => {
    const id = await newReview();
    const response = await cancelReview(id, {
      api_version: "1",
      reason: "Execution aborted",
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toMatchObject({
      review_id: id,
      status: "CANCELLED",
      reason: "Execution aborted",
    });
    expect(response.body).not.toHaveProperty("decision");
    expect(sfn.sent).toHaveLength(0);
    expect(publishedDetails()).toEqual([
      expect.objectContaining({ status: "CANCELLED", decision: null }),
    ]);
  });

  test("is idempotent", async () => {
    const id = await newReview();
    const body = { api_version: "1", reason: "Execution aborted" };
    await cancelReview(id, body);
    const again = await cancelReview(id, body);

    expect(again.statusCode).toBe(200);
    expect(again.body.status).toBe("CANCELLED");
    expect(eventBridge.sent).toHaveLength(1);
  });

  test("a cancelled review can't be confirmed", async () => {
    const id = await newReview();
    await cancelReview(id, { api_version: "1", reason: "nope" });
    const response = await confirmReview(id, approve(POEM));

    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({
      message: "This review was cancelled",
      status: "CANCELLED",
    });
  });

  test("a decided review can't be cancelled", async () => {
    const id = await newReview();
    await confirmReview(id, approve(POEM));
    const response = await cancelReview(id, { api_version: "1", reason: "x" });

    expect(response.statusCode).toBe(409);
    expect(dynamo.items.get(id)?.status).toBe("COMPLETED");
  });

  test("forbids other allowlisted machines", async () => {
    const id = await newReview();
    const response = await cancelReview(
      id,
      { api_version: "1", reason: "x" },
      OTHER_ALLOWED_MACHINE,
    );
    expect(response.statusCode).toBe(403);
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
  });

  test("forbids humans", async () => {
    const id = await newReview();
    const response = await request(buildTestApp())
      .post(`${API_PREFIX}/review/${id}/cancel`)
      .set("Authorization", bearer(await humanToken(ALLOWED_HUMAN)))
      .send({ api_version: "1", reason: "x" });
    expect(response.statusCode).toBe(403);
  });

  test("requires a reason", async () => {
    const id = await newReview();
    const response = await cancelReview(id, { api_version: "1" });
    expect(response.statusCode).toBe(400);
  });
});
