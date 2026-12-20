# human-review-api

Express + TypeScript API for HumanReview, run as a Docker image in Lambda (CloudFront → API Gateway → Lambda). See [`../PLAN.md`](../PLAN.md) for the design.

## Status

| Endpoint | Status |
|---|---|
| `GET /api/status`, `/api/status/info` | done |
| `POST /api/review` | done: validation, idempotency, expiry schedule, SES notify, ERROR on side-effect failure |
| `GET /api/review/{id}` | done (never returns `context`) |
| `POST /api/review/{id}/confirm` | done: response validated against `response_schema`, conditional write, 409 with who decided |
| `POST /api/review/{id}/cancel` | done: creator only, idempotent |
| Step Functions callback, `Review Resolved` event | done (inline after confirm/cancel; failures move the review to `ERROR`) |
| Expire handler (Scheduler target) | done: `dist/index-expire-lambda.handler`; idempotent; DLQ on each schedule |

## Layout

```
src/
  auth/          multi-issuer JWT verification (jose), allowlist middleware
  components/
    review/      controller, service, repository, validator (Ajv), SES + Scheduler
    status/
  config/        env-var config (index.ts) and AccessConfig (issuers + allowlists)
  container/     awilix DI: Cradle types and registrations
  loaders/       Express wiring, logger
  index.ts                local entrypoint (AccessConfig from a JSON file)
  index-api-lambda.ts     API Lambda entrypoint (AccessConfig from SSM)
  index-expire-lambda.ts  expire Lambda entrypoint (invoked by EventBridge Scheduler)
tests/           Vitest + supertest against the real app; AWS clients faked
scripts/         create-local-table.ts, expire-local.ts
```

## Configuration

**Env vars** (deployment settings): see `.env.example`. Outside `APP_ENV=local`, `EVENT_BUS_NAME`, `SCHEDULER_GROUP_NAME`, `SCHEDULER_TARGET_ARN`, `SCHEDULER_ROLE_ARN` and `SCHEDULER_DLQ_ARN` are required. Both Lambdas read the same env vars, so give them one shared block in Terraform. In Lambda, `CONFIG_SSM_PARAM_NAME` names the access config parameter.

**Access config** (who may call): JSON with `issuers`, `allowed_machine_principals` and `allowed_human_emails`, loaded once at startup. In Lambda it comes from the SSM parameter (SecureString); locally it comes from the file named by `HUMAN_REVIEW_CONFIG_FILE`. See `config.local.example.json`. Each issuer pins its accepted signing `algorithms` (asymmetric only): `["ES384"]` for STS, matching the client's default, and `["RS256"]` for Cognito. Changes take effect on the next cold start.

## Local development

```sh
docker compose up -d               # from the repo root: DynamoDB Local on :8000
cp api/.env.example .env           # env.ts reads ../.env relative to api/
cd api
cp config.local.example.json config.local.json   # gitignored; fill in issuers/allowlists
npm install
npm run create-local-table
npm run dev                        # http://localhost:8090/api/status
```

With `APP_ENV=local`, SES emails, expiry schedules, events and Step Functions callbacks are logged instead of sent. Since no schedule fires locally, expire a review by hand with `npm run expire-local -- <review_id>`.

**Tokens:** machine tokens are real STS `GetWebIdentityToken` tokens from your local AWS credentials (regional endpoint, audience `human-review`). Add your local identity's `sub` to `allowed_machine_principals`: for a role session (including SSO) it's the role ARN, `arn:aws:iam::<account>:role/<name>`. Human tokens come from logging in through the dev auth-service.

## Scripts

```sh
npm test            # Vitest
npm run typecheck   # src + tests + scripts
npm run check       # Biome format + lint (writes fixes)
npm run build       # tsc -> dist/
docker build -f Dockerfile-lambda -t human-review-api .
```

## Deployment

One image, two Lambdas:

| Lambda | Image command | Invoked by | Needs |
|---|---|---|---|
| API | `dist/index-api-lambda.handler` (default) | API Gateway | DynamoDB, SES, Scheduler (`CreateSchedule` + `iam:PassRole`), Step Functions, EventBridge, SSM |
| Expire | `dist/index-expire-lambda.handler` | EventBridge Scheduler | DynamoDB, Step Functions, EventBridge |

The scheduler role needs `lambda:InvokeFunction` on the expire Lambda and `sqs:SendMessage` on the DLQ. Alarm on the DLQ's depth: a message there means a review whose expiry never ran, which is still `PENDING`.

Tests don't mock JWT verification: they sign tokens with an in-memory key pair registered as trusted issuers, so issuer, audience, expiry, `token_use` and allowlist checks all run for real.
