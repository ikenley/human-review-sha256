/** Version of the HTTP contract. Bumped only for breaking changes. */
export const API_VERSION = "1";

export type ReviewStatus =
  | "PENDING"
  | "COMPLETED"
  | "EXPIRED"
  | "CANCELLED"
  | "ERROR";

export type ReviewDecision = "APPROVE" | "DENY";

export type TextPayload = {
  content_type: "text/plain" | "text/markdown";
  content: string;
};
export type JsonPayload = {
  content_type: "application/json";
  content: unknown;
};
/** What the human is reviewing. Large payloads will later use a claim check
 *  (`s3_uri` in place of `content`). */
export type ReviewPayload = TextPayload | JsonPayload;

/** How to call the source back. Server-side only: never returned to clients. */
export type ReviewContext =
  | { type: "STEP_FUNCTION"; task_token: string }
  | { type: "NONE" };

export type JsonSchemaObject = Record<string, unknown>;

/** A Review as the API reasons about it. Optional fields are sparse in DynamoDB. */
export type Review = {
  review_id: string;
  api_version: string;
  /** Opaque; owned by the caller and versioned per task_type. */
  schema_version: string;
  task_type: string;
  status: ReviewStatus;
  decision?: ReviewDecision;
  created_on: string;
  updated_on: string;
  expires_at: string;
  idempotency_key?: string;
  source_principal_id: string;
  /** The confirming human's `sub`. */
  confirmation_principal_id?: string;
  /** The confirming human's email, for "Already decided by X". */
  confirmation_email?: string;
  confirmation_timestamp?: string;
  notify: string[];
  /** Plain text. */
  title: string;
  /** Plain text. */
  description: string;
  payload: ReviewPayload;
  response_schema: JsonSchemaObject;
  ui_schema?: JsonSchemaObject;
  /** The human's answer, validated against response_schema. Set on APPROVE. */
  response?: Record<string, unknown>;
  /** Why it was denied (DENY) or cancelled (CANCELLED). */
  reason?: string;
  context: ReviewContext;
  error_detail?: string;
};

/** What GET returns: everything except the callback context. */
export type PublicReview = Omit<Review, "context">;

export const toPublicReview = (review: Review): PublicReview => {
  const { context: _context, ...rest } = review;
  return rest;
};

/** Body of POST /api/review, after validation. */
export type CreateReviewRequest = {
  api_version: string;
  idempotency_key?: string;
  task_type: string;
  schema_version: string;
  title: string;
  description: string;
  notify: string[];
  expires_at?: string;
  payload: ReviewPayload;
  response_schema: JsonSchemaObject;
  ui_schema?: JsonSchemaObject;
  context?: ReviewContext;
};

export type CreateReviewResponse = {
  review_id: string;
  status: ReviewStatus;
  url: string;
};

/** Body of POST /api/review/{id}/confirm, after validation. */
export type ConfirmReviewRequest =
  | {
      api_version: string;
      decision: "APPROVE";
      response: Record<string, unknown>;
    }
  | { api_version: string; decision: "DENY"; reason: string };

/** Body of POST /api/review/{id}/cancel, after validation. */
export type CancelReviewRequest = { api_version: string; reason: string };
