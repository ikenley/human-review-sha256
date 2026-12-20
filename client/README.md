# human-review-client

TypeScript client for the HumanReview API, for machine callers: agents, pipelines, and the Step Functions shim.

```ts
import { HumanReviewClient, stsTokenProvider } from "human-review-client";

const client = new HumanReviewClient({
  baseUrl: "https://review.example.com/api",
  getToken: stsTokenProvider({ audience: "human-review" }),
});

const { review_id, url } = await client.createReview({
  idempotency_key: "storybook-ord-98765", // makes retries safe
  task_type: "REVIEW_STORYBOOK_TEXT",
  schema_version: "1",
  title: "Confirm the storybook text",
  description: "Confirm or edit the following poem",
  notify: ["approver@example.com"],
  payload: { content_type: "text/markdown", content: poem },
  response_schema: {
    type: "object",
    properties: { title: { type: "string" } },
    required: ["title"],
  },
});

// Without a push callback, poll (or subscribe to the "Review Resolved" event):
const review = await client.waitForResolution(review_id);
if (review.status === "COMPLETED" && review.decision === "APPROVE") {
  use(review.response);
}
```

## API

| Method | Notes |
|---|---|
| `createReview(input)` | `api_version` is filled in. Returns `{ created, review_id, status, url }`; `created: false` means the idempotency key matched an existing review. |
| `getReview(id)` | The review without its callback context. |
| `cancelReview(id, reason)` | Only the creating principal may cancel. Idempotent. |
| `waitForResolution(id, { intervalMs, timeoutMs, signal })` | Polls until the status leaves `PENDING`. By default it waits until shortly after `expires_at`. |

**Errors:**
- `HumanReviewApiError`: has `status` and the parsed `body`, e.g. `{ message, errors }` for a 400.
- `HumanReviewTokenError`: the token provider failed; the original error is `cause`.
- `HumanReviewTimeoutError`: `waitForResolution` gave up.

**Retries:** network errors and 429/500/502/503/504 are retried (3 attempts, jittered backoff) only where a retry is safe: GET, cancel, and create *with* an `idempotency_key`. Token failures aren't retried.

## Tokens

`stsTokenProvider` calls STS `GetWebIdentityToken`, which requires IAM outbound identity federation to be enabled on the account and `sts:GetWebIdentityToken` on the caller's role. The token's `sub` is the role ARN, and that's what goes in the API's `allowed_machine_principals`. Tokens are signed with ES384 by default; pass `signingAlgorithm: "RS256"` only if the API's STS issuer also lists RS256 in its `algorithms`. Tokens are cached until 60 s before expiry. Any `() => Promise<string>` works as `getToken`.

## Development

```sh
npm install
npm test
npm run build   # -> dist/ (what consumers import)
```

`api/tests/integration/client-contract.test.ts` runs this client against the real API to catch drift between `src/types.ts` and the server.
