import { beforeEach, describe, expect, test } from "vitest";
import {
  ALLOWED_MACHINE,
  buildTestExpireHandler,
  dynamo,
  eventBridge,
  resetFakes,
  scheduler,
  sfn,
} from "../helpers/buildTestApp.ts";
import { namedError } from "../helpers/fakes.ts";
import {
  approve,
  cancelReview,
  confirmReview,
  createReview,
  TASK_TOKEN,
  validRequest,
} from "../helpers/requests.ts";

const expire = buildTestExpireHandler();
const context = { awsRequestId: "test-invocation" };

beforeEach(() => {
  resetFakes();
});

const newReview = async (overrides: Record<string, unknown> = {}) => {
  const response = await createReview(validRequest(overrides));
  expect(response.statusCode).toBe(201);
  return response.body.review_id as string;
};

/** Invokes the handler exactly as the review's own schedule would. */
const fireSchedule = async (reviewId: string) => {
  const schedule = scheduler.sent.find((s) => s.Name === reviewId);
  expect(schedule).toBeDefined();
  return expire(JSON.parse(schedule.Target.Input), context);
};

describe("expire handler", () => {
  test("expires a PENDING review, fails the task and publishes", async () => {
    const id = await newReview();
    const result = await fireSchedule(id);

    expect(result).toEqual({
      review_id: id,
      outcome: "EXPIRED",
      status: "EXPIRED",
    });
    expect(dynamo.items.get(id)).toMatchObject({ status: "EXPIRED" });
    expect(dynamo.items.get(id)).not.toHaveProperty("decision");

    expect(sfn.commands).toEqual(["SendTaskFailureCommand"]);
    expect(sfn.sent[0]).toEqual({
      taskToken: TASK_TOKEN,
      error: "HumanReview.Expired",
      cause: `Review ${id} expired at ${dynamo.items.get(id)?.expires_at}`,
    });

    expect(eventBridge.sent).toHaveLength(1);
    expect(JSON.parse(eventBridge.sent[0].Entries[0].Detail)).toEqual({
      review_id: id,
      task_type: "REVIEW_STORYBOOK_TEXT",
      schema_version: "1",
      status: "EXPIRED",
      decision: null,
      source_principal_id: ALLOWED_MACHINE,
    });
  });

  test("the schedule carries a dead-letter queue", async () => {
    const id = await newReview();
    const schedule = scheduler.sent.find((s) => s.Name === id);
    expect(schedule.Target.DeadLetterConfig).toEqual({
      Arn: "arn:aws:sqs:us-east-1:000000000000:test-expire-dlq",
    });
  });

  test("an expired review can't then be confirmed", async () => {
    const id = await newReview();
    await fireSchedule(id);

    const response = await confirmReview(id, approve({ title: "late" }));
    expect(response.statusCode).toBe(409);
    expect(response.body).toMatchObject({
      message: "This review has expired",
      status: "EXPIRED",
    });
  });

  test.each([
    [
      "confirmed",
      (id: string) => confirmReview(id, approve({ title: "Dragon Season" })),
      "COMPLETED",
    ],
    [
      "cancelled",
      (id: string) => cancelReview(id, { api_version: "1", reason: "x" }),
      "CANCELLED",
    ],
  ])(
    "does nothing for a review already %s",
    async (_label, resolve, status) => {
      const id = await newReview();
      await resolve(id);
      sfn.reset();
      eventBridge.reset();

      const result = await fireSchedule(id);

      expect(result).toEqual({
        review_id: id,
        outcome: "ALREADY_RESOLVED",
        status,
      });
      expect(dynamo.items.get(id)?.status).toBe(status);
      expect(sfn.sent).toHaveLength(0);
      expect(eventBridge.sent).toHaveLength(0);
    },
  );

  test("firing twice is harmless", async () => {
    const id = await newReview();
    await fireSchedule(id);
    const second = await fireSchedule(id);

    expect(second.outcome).toBe("ALREADY_RESOLVED");
    expect(sfn.sent).toHaveLength(1);
    expect(eventBridge.sent).toHaveLength(1);
  });

  test("losing a race to a confirm does nothing", async () => {
    const id = await newReview();
    dynamo.beforeUpdate = (pk) => {
      Object.assign(dynamo.items.get(pk) ?? {}, {
        status: "COMPLETED",
        decision: "APPROVE",
      });
      dynamo.beforeUpdate = null;
    };

    const result = await fireSchedule(id);

    expect(result).toEqual({
      review_id: id,
      outcome: "ALREADY_RESOLVED",
      status: "COMPLETED",
    });
    expect(sfn.sent).toHaveLength(0);
  });

  test("context NONE skips the callback but publishes", async () => {
    const id = await newReview({ context: { type: "NONE" } });
    const result = await fireSchedule(id);

    expect(result.status).toBe("EXPIRED");
    expect(sfn.sent).toHaveLength(0);
    expect(eventBridge.sent).toHaveLength(1);
  });

  test("a failed callback moves the review to ERROR without throwing", async () => {
    const id = await newReview();
    // e.g. the execution was already stopped or timed out on its own.
    sfn.failWith = namedError("TaskDoesNotExist", "Task does not exist");

    const result = await fireSchedule(id);

    expect(result).toEqual({
      review_id: id,
      outcome: "EXPIRED",
      status: "ERROR",
    });
    expect(dynamo.items.get(id)).toMatchObject({
      status: "ERROR",
      error_detail: "Callback failed: TaskDoesNotExist: Task does not exist",
    });
    expect(JSON.parse(eventBridge.sent[0].Entries[0].Detail).status).toBe(
      "ERROR",
    );
  });

  test("a missing review is a no-op", async () => {
    const result = await expire({ review_id: "deleted-by-ttl" }, context);
    expect(result).toEqual({
      review_id: "deleted-by-ttl",
      outcome: "NOT_FOUND",
      status: null,
    });
  });

  test("throws on a storage failure, so the scheduler retries", async () => {
    const id = await newReview();
    const send = dynamo.send.bind(dynamo);
    dynamo.send = async () => {
      throw namedError("ProvisionedThroughputExceededException");
    };
    try {
      await expect(fireSchedule(id)).rejects.toThrow(
        "ProvisionedThroughputExceededException",
      );
    } finally {
      dynamo.send = send;
    }
    expect(dynamo.items.get(id)?.status).toBe("PENDING");
  });

  test.each([
    ["null", null],
    ["a string", "review-id"],
    ["a missing review_id", {}],
    ["an empty review_id", { review_id: "" }],
  ])("throws on %s as the event", async (_label, event) => {
    await expect(expire(event, context)).rejects.toThrow(
      "Invalid expire event",
    );
  });
});
