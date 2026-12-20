/**
 * The HumanReview HTTP contract (api_version "1"), as callers see it.
 *
 * These mirror the API's own types. They're kept separate so the client has
 * no dependency on the server package. api/tests/integration/client-contract.test.ts
 * runs this client against the real API to catch drift.
 */

export const API_VERSION = "1";

export type ReviewStatus =
  | "PENDING"
  | "COMPLETED"
  | "EXPIRED"
  | "CANCELLED"
  | "ERROR";

export type ReviewDecision = "APPROVE" | "DENY";

export type ReviewPayload =
  | { content_type: "text/plain" | "text/markdown"; content: string }
  | { content_type: "application/json"; content: unknown };

export type ReviewContext =
  | { type: "STEP_FUNCTION"; task_token: string }
  | { type: "NONE" };

export type JsonSchemaObject = Record<string, unknown>;

/** Body of POST /api/review. `api_version` is filled in by the client. */
export type CreateReviewInput = {
  /** Makes retries safe: the same principal + key always maps to one review. */
  idempotency_key?: string;
  task_type: string;
  /** Opaque; owned by the caller and versioned per task_type. */
  schema_version: string;
  /** Plain text. */
  title: string;
  /** Plain text. */
  description: string;
  /** Reviewers to email. Each must be on the API's human allowlist. */
  notify: string[];
  /** ISO 8601. Defaults to 7 days from now; at most 1 year. */
  expires_at?: string;
  payload: ReviewPayload;
  /** JSON Schema with `type: "object"` at the root. */
  response_schema: JsonSchemaObject;
  /** Optional react-jsonschema-form uiSchema. */
  ui_schema?: JsonSchemaObject;
  context?: ReviewContext;
};

export type CreateReviewResult = {
  /** False when the idempotency key matched an existing review. */
  created: boolean;
  review_id: string;
  status: ReviewStatus;
  /** Link to the review UI. */
  url: string;
};

/** What GET returns. The callback context is never included. */
export type Review = {
  review_id: string;
  api_version: string;
  schema_version: string;
  task_type: string;
  status: ReviewStatus;
  decision?: ReviewDecision;
  created_on: string;
  updated_on: string;
  expires_at: string;
  idempotency_key?: string;
  source_principal_id: string;
  confirmation_principal_id?: string;
  confirmation_email?: string;
  confirmation_timestamp?: string;
  notify: string[];
  title: string;
  description: string;
  payload: ReviewPayload;
  response_schema: JsonSchemaObject;
  ui_schema?: JsonSchemaObject;
  response?: Record<string, unknown>;
  reason?: string;
  error_detail?: string;
};
