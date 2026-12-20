# human-review

An abstract manual approval service for task orchestration and agentic workflows in AWS. The goal is the smallest version possible that is still generalizable across multiple sources.

## Workflow

1. **Request review:** A source creates a Review Request. Sources include an agent framework (e.g. Strands on Bedrock AgentCore Runtime or Lambda), a data pipeline, or workflow orchestration (AWS Step Functions, via a small Lambda shim).
2. **Store and notify:** The HumanReview API stores the Review in DynamoDB, schedules its expiry, and emails each address in `notify` (SES) with the title, description, and a link.
3. **Decide:** A human opens the link, logs in, reviews the `payload`, fills out the form generated from `response_schema`, and clicks `Approve` or `Deny` (Deny requires a `reason`).
4. **Resolve:** The API records the decision, then:
   - publishes a `Review Resolved` event to the core EventBridge bus (all sources), and
   - for `context.type = STEP_FUNCTION`, calls back via `SendTaskSuccess` / `SendTaskFailure`.
5. **Resume:** The source resumes. It is woken by the Step Functions callback, by an EventBridge rule, or by polling `GET /api/review/{id}`.

## Review lifecycle

The human's decision is kept separate from the review's lifecycle, so a failed callback doesn't lose what the human decided.

```
status:   PENDING ──confirm──▶ COMPLETED
             │                     │ (callback fails)
             │                     ▼
             │                   ERROR   (error_detail set; decision preserved)
             ├──cancel──▶ CANCELLED
             └──expires_at reached──▶ EXPIRED

decision: APPROVE | DENY   (only set when a human confirms)
```

- Every transition out of `PENDING` is a DynamoDB conditional update (`status = PENDING`). That makes double-confirm, confirm-vs-expire, and confirm-vs-cancel races safe.
- When a confirm loses the race, the UI shows *"Already decided by {confirmation_email} at {confirmation_timestamp}"* (or *"Expired"* / *"Cancelled"*).
- `ERROR` keeps the human's `decision`, so an errored review still can't be decided again.

## API layer

Same stack as `ai-app/api`: Node, TypeScript, Express, Docker image, hosted in a Lambda function. All paths begin with `/api`, which CloudFront routes to the Lambda.

Request and response bodies carry `api_version` (currently `"1"`), the version of this HTTP contract.

### `POST /api/review` (machine)

Create a Review, schedule its expiry, and email the `notify` list.

```jsonc
{
  "api_version": "1",
  "idempotency_key": "storybook-ord-98765-text",   // optional; see Idempotency
  "task_type": "REVIEW_STORYBOOK_TEXT",
  "schema_version": "1",                            // opaque; owned by the caller, versioned per task_type
  "title": "Confirm the storybook text",            // plain text
  "description": "Confirm or edit the following poem", // plain text
  "notify": ["approver@example.com"],               // each must be in allowed_human_emails
  "expires_at": "2026-12-23T15:30:00Z",             // optional; default now + 7d, max now + 1 year
  "payload": {
    "content_type": "text/markdown",                // text/plain | text/markdown | application/json
    "content": "# Dragon Season\n..."
  },
  "response_schema": { /* JSON Schema, see Data layer */ },
  "ui_schema": { /* optional RJSF uiSchema */ },
  "context": {                                      // server-side only; never returned to the UI
    "type": "STEP_FUNCTION",                        // STEP_FUNCTION | NONE
    "task_token": "AAAA..."
  }
}
```

- `201 { "review_id", "status": "PENDING", "url" }`
- `200` with the existing review if the `idempotency_key` was already used by this principal.
- `400` if `response_schema` isn't a valid JSON Schema (Ajv compile), if a `notify` address isn't allowlisted, or if `expires_at` is in the past or more than 1 year out. The 1-year maximum matches the longest a Step Functions Standard execution can run.

**`schema_version`** is opaque to HumanReview. Each `task_type` owns its own versioning: `REVIEW_STORYBOOK_TEXT` v3 and `APPROVE_REFUND` v1 are unrelated. HumanReview stores the value and returns it on `GET` and in events, so consumers can interpret `response` correctly.

### `GET /api/review/{review_id}` (human or machine)

Returns the Review **without `context`**. The UI uses this to render the form, and pull-based sources use it to poll.

### `POST /api/review/{review_id}/confirm` (human)

```jsonc
{ "api_version": "1", "decision": "APPROVE", "response": { /* validated against response_schema with Ajv */ } }
{ "api_version": "1", "decision": "DENY", "reason": "The second stanza doesn't scan" }
```

- `200` with the updated review. If the callback or event fails, the decision is still recorded: the review comes back with `status: ERROR` and `error_detail`, still as a `200`.
- `409` if no longer `PENDING`, or if `expires_at` has passed but the expiry schedule hasn't fired yet. The body includes `status`, `decision`, `confirmation_email` and `confirmation_timestamp`.
- `400` if `response` fails validation against `response_schema`, or a DENY has no `reason`. APPROVE carries only `response`; DENY carries only `reason`.
- `413` if the response would push the item past 350 KB, or (for Step Functions sources) the task output past 256 KiB.

### `POST /api/review/{review_id}/cancel` (machine)

```jsonc
{ "api_version": "1", "reason": "Execution aborted" }
```

Sets `CANCELLED`, stores `reason`, and publishes the event. It does **not** call back to Step Functions, because the source asked for the cancel. Only the creating principal may cancel (`sub == source_principal_id`).

- `200` with the updated review. Cancelling an already `CANCELLED` review also returns `200` (idempotent).
- `409` if the review is in any other non-`PENDING` state.

### Front-end route

`GET /review/{review_id}` is the SPA route (not under `/api`). It needs CloudFront's SPA fallback to `index.html`, as in `ai_app`.

### Idempotency

When `idempotency_key` is present, `review_id = uuidv5(NAMESPACE, source_principal_id + ":" + idempotency_key)`, where `NAMESPACE` is a fixed random UUID. The create is a conditional put (`attribute_not_exists(pk)`). If it fails, return the existing item. Without a key, `review_id` is a random uuidv4.

UUIDv5 is deterministic, not random: anyone who knows the principal and key can compute the ID. That's acceptable because no endpoint relies on ID secrecy, and all of them require authentication. Including the principal in the name stops one source from colliding with or claiming another's key.

### Callbacks and events

After any transition out of `PENDING`, the handler (confirm, cancel or expire) does two things inline:

1. **Event:** `PutEvents` to the core custom bus (`/${namespace}/${env}/core/event_bus_name`):
   - `source: "human-review"`, `detail-type: "Review Resolved"`
   - `detail: { review_id, task_type, schema_version, status, decision, source_principal_id }`
   - Subscribers filter on `detail.task_type` / `detail.status` and then `GET` the review for the response. That keeps response data off the bus.
2. **Step Functions adapter** (`context.type = STEP_FUNCTION`):

   | Outcome | Call |
   |---|---|
   | `COMPLETED` + `APPROVE` / `DENY` | `SendTaskSuccess` with output `{ review_id, schema_version, decision, response, reason }`. DENY is a business outcome, not a failure: the state machine branches on `$.decision` with a Choice state. |
   | `EXPIRED` | `SendTaskFailure` with error `HumanReview.Expired` |
   | `CANCELLED` | none |

   If the callback fails, set `status = ERROR` and fill `error_detail`, and log at error level (the log triggers the alarm).

### Expiry

- On create, make a one-time **EventBridge Scheduler** schedule, `at(expires_at)`, named after the `review_id`, with `ActionAfterCompletion: DELETE`. It targets the expire handler.
- The expire handler does a conditional update `PENDING → EXPIRED`, then runs the callback and event step. If the review was already resolved, it does nothing, so schedules don't need to be deleted on confirm.
- The schedule is the clock: the handler doesn't re-check `expires_at`, because a schedule deletes itself after firing, so refusing an early firing would leave the review `PENDING` forever.
- Storage errors are thrown so the scheduler retries (default: 185 attempts over 24 hours) and then sends the invocation to a DLQ (`SCHEDULER_DLQ_ARN`), which gets an alarm. Callback and event failures aren't thrown; they move the review to `ERROR` as usual.
- The handler is a second entrypoint in the same image (`dist/index-expire-lambda.handler`). It builds a smaller container with no auth or Express, and needs no SSM parameter.
- DynamoDB TTL is used **only for cleanup**: `ttl = expires_at + 90 days`.

## Data layer

One DynamoDB table with a partition key only. There's no sort key and no GSIs until a list view needs one.

```jsonc
{
  "pk": "d718c0b5-b015-447c-bd40-173c8af35fb7",       // review_id (uuidv4, or uuidv5 when idempotency_key is set)
  "api_version": "1",
  "schema_version": "1",
  "task_type": "REVIEW_STORYBOOK_TEXT",
  "status": "PENDING",                                  // PENDING | COMPLETED | EXPIRED | CANCELLED | ERROR
  "decision": null,                                     // APPROVE | DENY (set on confirm)
  "created_on": "2026-12-16T15:30:00Z",
  "updated_on": "2026-12-16T15:30:00Z",
  "expires_at": "2026-12-23T15:30:00Z",
  "ttl": 1789912200,                                    // epoch seconds; expires_at + 90 days
  "idempotency_key": "storybook-ord-98765-text",        // sparse
  "source_principal_id": "arn:aws:iam::924586450630:role/ik-dev-storybook-lambda", // JWT sub
  "confirmation_principal_id": "user_12345",            // sparse; JWT sub of the human
  "confirmation_email": "approver@example.com",         // sparse; for "Already decided by X"
  "confirmation_timestamp": "2026-12-16T15:37:00Z",    // sparse
  "notify": ["approver@example.com"],
  "title": "Confirm the storybook text",
  "description": "Confirm or edit the following poem",
  "payload": { "content_type": "text/markdown", "content": "# Dragon Season\n..." },
  "response_schema": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "title": "Title", "default": "Dragon Season" },
      "lines": {
        "type": "array",
        "title": "Lines",
        "default": ["Spring", "Summer", "Fall", "Winter"],
        "items": { "type": "string" }
      }
    },
    "required": ["title"]
  },
  "ui_schema": {},                                      // optional
  "response": null,                                     // set on APPROVE (and optionally DENY)
  "reason": null,                                       // required on DENY and cancel
  "context": {                                          // server-side only
    "type": "STEP_FUNCTION",
    "task_token": "AAAA..."
  },
  "error_detail": null                                  // sparse; set when status = ERROR
}
```

- **Audit:** `response` plus the schema `default`s is enough to reconstruct what changed. There's no separate diff.
- **Large payloads:** payloads are expected to stay well under the 400 KB item limit. If they grow, use the claim-check pattern: `payload: { "content_type": ..., "s3_uri": "s3://..." }`.

## Front-end

Vite + React (same as `ai-app/frontend`), reusing its auth-service login flow.

- **Forms:** `@rjsf/core` (react-jsonschema-form) generates the form from `response_schema` / `ui_schema`. The same schema is validated server-side with **Ajv**.
- **Payload rendering:** `text/plain` as preformatted text, `text/markdown` with a safe renderer (no raw HTML), `application/json` pretty-printed.
- **Title / description:** plain text only, never rendered as HTML (in the UI and in email).
- **Already-decided state:** a read-only view showing the decision, who made it and when.

## Authentication and authorization

The API accepts JWTs from a configured **list of trusted issuers**. Adding a non-AWS machine issuer later is just config.

1. **Machines:** AWS STS `GetWebIdentityToken` (IAM outbound identity federation).
   - One-time setup: `aws iam enable-outbound-web-identity-federation` returns the account's issuer URL.
   - Caller roles need `sts:GetWebIdentityToken` and must use a **regional** STS endpoint.
   - Verify signatures against `{issuer}/.well-known/jwks.json`; pin `iss`, `aud` and the signing algorithm. Clients request **ES384** by default (security over portability); an issuer's `algorithms` list is relaxed to include RS256 only if some caller needs it. The identity is `sub`, which for a role session is the **role ARN** (`arn:aws:iam::<account>:role/<name>`), not the assumed-role session ARN, per the AWS token-claims docs.
2. **Humans:** the centralized auth-service, using the same middleware and UI login flow as `ai-app/api`. The identity is `sub`, and `email` is checked against the allowlist.

### Allowlists (coarse authorization for v1)

One SSM parameter (SecureString, JSON), loaded once at Lambda startup:

```
/${namespace}/${env}/human-review/config
{
  "issuers": [
    { "name": "aws-sts", "kind": "machine", "issuer": "<account issuer URL>", "audience": "human-review",
      "algorithms": ["ES384"] },
    { "name": "auth-service", "kind": "human", "issuer": "https://cognito-idp.<region>.amazonaws.com/<pool>",
      "audience": "<app client id>", "algorithms": ["RS256"], "token_use": "id" }
  ],
  "allowed_machine_principals": ["arn:aws:iam::924586450630:role/ik-dev-storybook-lambda"],
  "allowed_human_emails": ["approver@example.com"]
}
```

The trusted issuers live in the same document, so adding a non-AWS machine issuer is a config change. Each issuer must list its accepted `algorithms` (asymmetric only; `HS*` and `none` fail validation at startup). Cognito signs only with RS256.

| Endpoint | Who |
|---|---|
| `POST /api/review` | machine with `sub` in `allowed_machine_principals` |
| `POST /api/review/{id}/cancel` | the creating machine principal |
| `POST /api/review/{id}/confirm` | human with `email` in `allowed_human_emails` |
| `GET /api/review/{id}` | any allowlisted machine or human |

- `notify` addresses must also be in `allowed_human_emails`, so a buggy source can't email arbitrary people.
- `ai-app`'s `SsmParamLoader` flattens JSON into env vars (strings only), so this needs a small variant that keeps the parsed config object.
- Changes take effect on the next cold start (a redeploy forces that).

## Notifications

SES (the account is out of the sandbox). One email per `notify` address containing the plain-text `title` and `description` and a link to `https://{domain}/review/{review_id}`. No payload content is included. There are no reminders or escalation in v1.

## TypeScript client

A tiny package in this repo (`client/`); see `client/README.md`.

- `stsTokenProvider()`: `GetWebIdentityToken` with the configured audience, cached until 60 s before expiry
- `createReview(req)`, `getReview(id)`, `cancelReview(id, reason)`
- `waitForResolution(id, { intervalMs, timeoutMs })`: a polling helper for pull-based sources
- Retries 429/5xx and network errors only where safe: GET, cancel, and create with an `idempotency_key`
- Its wire types are a copy of the API's; `api/tests/integration/client-contract.test.ts` runs the client against the real API to catch drift

## Step Functions shim

`sfn-shim/` is the client's first user; see `sfn-shim/README.md` for the state machine snippet.

- The state machine invokes it with `lambda:invoke.waitForTaskToken`, passing `{ task_token, review }`. The shim calls `createReview` with `context: { type: "STEP_FUNCTION", task_token }`.
- **Idempotency key = SHA-256 of the task token.** Async Lambda retries and duplicate deliveries reuse the token, so they map to one review. A state-level `Retry` gets a new token, and so a new review.
- **The shim fails the task itself.** The invocation is asynchronous, so the state can't see a thrown error. The shim calls `SendTaskFailure` with `HumanReview.InvalidRequest`, `HumanReview.Unauthorized` or `HumanReview.CreateFailed`. It throws only when it can't (no token, or `SendTaskFailure` failed).
- **Packaging:** bundled with esbuild (client and AWS SDK included) into its own small image, built from the repo root.

## Repository layout

```
api/        Express API (Lambda Docker image), incl. expire handler entrypoint
frontend/   Vite + React SPA
client/     TypeScript client
sfn-shim/   Step Functions → HumanReview Lambda shim
docker-compose.yml   DynamoDB Local
```

## Infrastructure

Terraform in `template-infrastructure/dev/human_review`, forked from `ai_app`, with the same CodeBuild `buildspec.yml` flow.

- CloudFront: `/api/*` → Lambda (Docker image); default → S3 React SPA (with SPA fallback)
- DynamoDB table (pk only, TTL on `ttl`)
- API Lambda IAM: DynamoDB, `ses:SendEmail`, `states:SendTaskSuccess` / `SendTaskFailure`, `events:PutEvents` on the core bus, `scheduler:CreateSchedule` + `iam:PassRole` for the scheduler role, `ssm:GetParameter` on the config
- Expire Lambda: same image, command `dist/index-expire-lambda.handler`, same env vars as the API Lambda
- EventBridge Scheduler group + execution role (`lambda:InvokeFunction` on the expire Lambda, `sqs:SendMessage` on the DLQ)
- SQS dead-letter queue for failed expiry invocations, with a depth alarm
- SSM config parameter (value managed outside Terraform, or with `lifecycle { ignore_changes = [value] }`)
- sfn-shim Lambda (its own image, built from the repo root with `sfn-shim/Dockerfile`; 60 s timeout; `sts:GetWebIdentityToken` + `states:SendTaskFailure`; its role ARN in `allowed_machine_principals`)
- Outbound identity federation: the API's STS issuer entry needs the account's issuer URL from `aws iam get-outbound-web-identity-federation-info`
- Outbound identity federation enabled on the account (one-time CLI step)

## Local development and testing

- DynamoDB Local via docker-compose, as in ai-app
- The SFN client is mocked behind an interface for unit and integration tests
- Vitest for API and client
- **Config:** in Lambda, config is loaded from SSM. Locally, it's loaded from a gitignored JSON file named by an env var (`HUMAN_REVIEW_CONFIG_FILE`), so local runs don't need the shared SSM parameter.

### Local auth

- **Machine tokens (local dev):** use real tokens. With local AWS credentials (e.g. an SSO profile) that are allowed `sts:GetWebIdentityToken`, the client or a `scripts/get-token.ts` helper calls regional STS. The local API verifies against the account's real issuer JWKS, which needs internet access. The local config's `allowed_machine_principals` must include the `sub` of *your* local identity: the ARN of the role behind your SSO session (decode a token to confirm).
- **Human tokens (local dev):** log in through a dev auth-service, using the same flow as ai-app's local setup. The AWS SDK can't issue these.
- **Tests:** don't mock the verifier. Generate an in-memory key pair and JWKS (`jose`), register it as a trusted issuer in the test config, and sign machine and human test tokens with it. That runs the real verification path (issuer, audience, expiry and allowlist checks) without a network call.

## Observability

- Structured JSON logs (`review_id`, `task_type`, `status`, `event`)
- A CloudWatch metric filter and alarm on `status = ERROR` transitions, plus Lambda errors

## Deferred

1. **Granular authorization:** restricting which principals can see or decide which reviews (beyond the global allowlists).
2. **List / inbox view:** add a GSI when there is a defined access pattern.
3. **Reminders and escalation.**
4. **Claim-check payloads in S3.**
5. **Other push adapters:** beyond Step Functions; EventBridge covers the rest for now.
6. **Cross-account event subscriptions.**

## Open questions

None currently.
