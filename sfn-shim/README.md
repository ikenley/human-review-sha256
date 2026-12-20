# human-review-sfn-shim

A Lambda that lets a Step Functions state wait on a human. The state invokes it with `.waitForTaskToken`. The shim creates a review carrying the task token, and HumanReview later resumes the execution:

| Review outcome | What the state gets |
|---|---|
| Approved or denied | Success, output `{ review_id, schema_version, decision, response, reason }` |
| Expired | Failure, error `HumanReview.Expired` |
| Cancelled | Nothing (whoever cancelled is expected to stop the execution) |

## Using it in a state machine

```jsonc
"RequestReview": {
  "Type": "Task",
  "Resource": "arn:aws:states:::lambda:invoke.waitForTaskToken",
  "Parameters": {
    "FunctionName": "<shim function ARN>",
    "Payload": {
      "task_token.$": "$$.Task.Token",
      "review": {
        "task_type": "REVIEW_STORYBOOK_TEXT",
        "schema_version": "1",
        "title": "Confirm the storybook text",
        "description": "Confirm or edit the following poem",
        "notify": ["approver@example.com"],
        "payload": { "content_type": "text/markdown", "content.$": "$.poem" },
        "response_schema": {
          "type": "object",
          "properties": { "title": { "type": "string" } },
          "required": ["title"]
        }
      }
    }
  },
  // A little longer than the review's expiry (default 7 days), so
  // HumanReview.Expired arrives before States.Timeout.
  "TimeoutSeconds": 691200,
  "Retry": [
    { "ErrorEquals": ["HumanReview.CreateFailed"], "IntervalSeconds": 30, "MaxAttempts": 2, "BackoffRate": 2 }
  ],
  "Catch": [
    { "ErrorEquals": ["HumanReview.Expired"], "ResultPath": "$.error", "Next": "ReviewExpired" },
    { "ErrorEquals": ["States.ALL"], "ResultPath": "$.error", "Next": "ReviewFailed" }
  ],
  "ResultPath": "$.review",
  "Next": "IsApproved"
},
"IsApproved": {
  "Type": "Choice",
  "Choices": [{ "Variable": "$.review.decision", "StringEquals": "APPROVE", "Next": "UseApprovedText" }],
  "Default": "HandleDenial"
}
```

`review` is a `POST /api/review` body without `api_version`, `idempotency_key` or `context`; the shim sets those.

## Failures

Step Functions invokes `.waitForTaskToken` Lambdas **asynchronously**, so the state never sees the shim's return value or exceptions. To avoid leaving the execution waiting until `TimeoutSeconds`, the shim fails the task itself:

| Error | When | Retry? |
|---|---|---|
| `HumanReview.InvalidRequest` | API 400/413, or a malformed `review` | No |
| `HumanReview.Unauthorized` | No STS token, or API 401/403 (shim role not allowlisted) | No |
| `HumanReview.CreateFailed` | 5xx or network errors after the client's 3 attempts, or the review ended in `ERROR` | Reasonable |

The shim only throws when it can't fail the task: either the event has no `task_token`, or `SendTaskFailure` itself failed. Lambda's async retries (2 by default) then run it again.

**Idempotency:** the review's `idempotency_key` is a SHA-256 of the task token. A duplicate or retried async delivery carries the same token, so it maps to the same review and sends no second email. A state-level `Retry` gets a new token and therefore a new review. If the earlier attempt actually created a review whose response was lost, that review stays `PENDING` until it expires, and deciding it would fail against its stale token (status `ERROR`).

## Deployment

- **Image:** `docker build -f sfn-shim/Dockerfile .` from the repo root (it needs `client/`). The bundle includes the AWS SDK, so the runtime needs no `node_modules`.
- **Env:** `HUMAN_REVIEW_API_URL` (e.g. `https://review.example.com/api`), and optionally `HUMAN_REVIEW_AUDIENCE` (default `human-review`). Set `NODE_OPTIONS=--enable-source-maps` for readable stack traces.
- **Timeout:** 60 s. The client makes up to 3 attempts with a 10 s timeout each.
- **Execution role:**
  - `sts:GetWebIdentityToken`
  - `states:SendTaskFailure` on the state machines that use it
- **Allowlist:** add the role's ARN (`arn:aws:iam::<account>:role/<name>`, the token's `sub`) to `allowed_machine_principals` in the API's access config.
- **State machine role:** `lambda:InvokeFunction` on the shim.

## Development

```sh
npm install        # links ../client
npm test           # builds ../client first; the shim imports its dist/
npm run typecheck
npm run build      # -> dist/index.mjs
```
