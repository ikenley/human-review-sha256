import { Ajv, type ErrorObject, type ValidateFunction } from "ajv";
import addFormatsModule from "ajv-formats";
import { badRequest } from "../../middleware/HttpException.ts";
import {
  API_VERSION,
  type CancelReviewRequest,
  type ConfirmReviewRequest,
  type CreateReviewRequest,
  type JsonSchemaObject,
} from "./Review.ts";

// ajv-formats is CommonJS; depending on interop the function is the default
// export or its `default` property.
const addFormats: (ajv: Ajv) => Ajv =
  (addFormatsModule as any).default ?? addFormatsModule;

/** Schema for the body of POST /api/review. */
export const createReviewRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "api_version",
    "task_type",
    "schema_version",
    "title",
    "description",
    "notify",
    "payload",
    "response_schema",
  ],
  properties: {
    api_version: { const: API_VERSION },
    idempotency_key: { type: "string", minLength: 1, maxLength: 256 },
    task_type: { type: "string", minLength: 1, maxLength: 128 },
    schema_version: { type: "string", minLength: 1, maxLength: 64 },
    title: { type: "string", minLength: 1, maxLength: 200 },
    description: { type: "string", maxLength: 4000 },
    notify: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      uniqueItems: true,
      items: { type: "string", format: "email", maxLength: 254 },
    },
    expires_at: { type: "string", format: "date-time" },
    payload: {
      type: "object",
      additionalProperties: false,
      required: ["content_type", "content"],
      properties: {
        content_type: {
          enum: ["text/plain", "text/markdown", "application/json"],
        },
        content: {},
      },
      if: { properties: { content_type: { const: "application/json" } } },
      else: { properties: { content: { type: "string" } } },
    },
    // Root must be an object so `response` is always a JSON object.
    response_schema: {
      type: "object",
      required: ["type"],
      properties: { type: { const: "object" } },
    },
    ui_schema: { type: "object" },
    context: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["type", "task_token"],
          properties: {
            type: { const: "STEP_FUNCTION" },
            task_token: { type: "string", minLength: 1, maxLength: 4096 },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["type"],
          properties: { type: { const: "NONE" } },
        },
      ],
    },
  },
} as const;

const reasonSchema = { type: "string", minLength: 1, maxLength: 4000 } as const;

/** Schema for the body of POST /api/review/{id}/confirm. The response itself
 *  is validated separately, against the review's own response_schema. */
export const confirmReviewRequestSchema = {
  type: "object",
  required: ["decision"],
  // Picks the branch by `decision`, so errors describe that branch only
  // instead of both.
  discriminator: { propertyName: "decision" },
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["api_version", "decision", "response"],
      properties: {
        api_version: { const: API_VERSION },
        decision: { const: "APPROVE" },
        response: { type: "object" },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["api_version", "decision", "reason"],
      properties: {
        api_version: { const: API_VERSION },
        decision: { const: "DENY" },
        reason: reasonSchema,
      },
    },
  ],
} as const;

/** Schema for the body of POST /api/review/{id}/cancel. */
export const cancelReviewRequestSchema = {
  type: "object",
  additionalProperties: false,
  required: ["api_version", "reason"],
  properties: {
    api_version: { const: API_VERSION },
    reason: reasonSchema,
  },
} as const;

const formatErrors = (errors: ErrorObject[] | null | undefined) =>
  (errors ?? []).map((e) => ({
    path: e.instancePath || "/",
    message: e.message ?? "invalid",
  }));

/**
 * Validates create requests and caller-supplied response schemas.
 *
 * Response schemas come from allowlisted machine callers, not end users, but
 * they are still compiled at runtime; `pattern` keywords run as JS regexes, so
 * a hostile schema could be slow. Acceptable for v1 given the allowlist.
 */
export default class ReviewValidator {
  private ajv: Ajv;
  private validateCreate: ValidateFunction;
  private validateConfirm: ValidateFunction;
  private validateCancel: ValidateFunction;

  constructor() {
    this.ajv = new Ajv({ allErrors: true, strict: false, discriminator: true });
    addFormats(this.ajv);
    this.validateCreate = this.ajv.compile(createReviewRequestSchema);
    this.validateConfirm = this.ajv.compile(confirmReviewRequestSchema);
    this.validateCancel = this.ajv.compile(cancelReviewRequestSchema);
  }

  /** Throws 400 with a list of problems, or returns the typed request. */
  public parseCreateRequest(body: unknown): CreateReviewRequest {
    if (!this.validateCreate(body)) {
      throw badRequest("Invalid review request", {
        errors: formatErrors(this.validateCreate.errors),
      });
    }
    const request = body as CreateReviewRequest;
    this.assertValidResponseSchema(request.response_schema);
    return request;
  }

  /** Throws 400, or returns the typed request. Doesn't check `response`
   *  against the review's schema; see validateResponse. */
  public parseConfirmRequest(body: unknown): ConfirmReviewRequest {
    if (!this.validateConfirm(body)) {
      throw badRequest("Invalid confirm request", {
        errors: formatErrors(this.validateConfirm.errors),
      });
    }
    return body as ConfirmReviewRequest;
  }

  public parseCancelRequest(body: unknown): CancelReviewRequest {
    if (!this.validateCancel(body)) {
      throw badRequest("Invalid cancel request", {
        errors: formatErrors(this.validateCancel.errors),
      });
    }
    return body as CancelReviewRequest;
  }

  /** Meta-validates and compiles a caller's response schema. Throws 400 if
   *  invalid. */
  public assertValidResponseSchema(schema: JsonSchemaObject): void {
    this.withCompiled(schema, () => undefined);
  }

  /** Validates a human's response against the review's schema (for confirm).
   *  Returns the list of problems; empty means valid. */
  public validateResponse(schema: JsonSchemaObject, response: unknown) {
    return this.withCompiled(schema, (validate) =>
      validate(response) ? [] : formatErrors(validate.errors),
    );
  }

  /** Compiles, uses, then evicts a schema. Ajv caches every compiled schema
   *  in a Map for the life of the instance, and each review brings its own,
   *  so keeping them would leak memory in a warm Lambda. */
  private withCompiled<T>(
    schema: JsonSchemaObject,
    use: (validate: ValidateFunction) => T,
  ): T {
    if (!this.ajv.validateSchema(schema)) {
      throw badRequest("Invalid response_schema", {
        errors: formatErrors(this.ajv.errors),
      });
    }
    // Drop $id so caller schemas can't collide in Ajv's registry.
    const { $id: _id, ...anonymous } = schema;
    let validate: ValidateFunction;
    try {
      validate = this.ajv.compile(anonymous);
    } catch (e: any) {
      throw badRequest("Invalid response_schema", {
        errors: [{ path: "/response_schema", message: e?.message }],
      });
    }
    try {
      return use(validate);
    } finally {
      this.ajv.removeSchema(anonymous);
    }
  }
}
