import { readFile } from "node:fs/promises";
import { GetParameterCommand, type SSMClient } from "@aws-sdk/client-ssm";
import { Ajv } from "ajv";

export type PrincipalKind = "machine" | "human";

/** Asymmetric JWS algorithms only: the API holds public keys, never shared
 *  secrets, so HS* (and "none") can't be configured. */
export const SIGNING_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

export type SigningAlgorithm = (typeof SIGNING_ALGORITHMS)[number];

/** A JWT issuer the API trusts. */
export type TrustedIssuer = {
  /** Short label for logs, e.g. "aws-sts" or "auth-service". */
  name: string;
  /** Which kind of principal this issuer's tokens represent. */
  kind: PrincipalKind;
  /** Must equal the token's `iss` claim exactly. */
  issuer: string;
  /** Must appear in the token's `aud` claim. */
  audience: string;
  /** The only `alg` values accepted from this issuer, e.g. ["ES384"] for STS,
   *  ["RS256"] for Cognito. Required, so each issuer is pinned explicitly. */
  algorithms: SigningAlgorithm[];
  /** Defaults to `${issuer}/.well-known/jwks.json` (true for STS and Cognito). */
  jwks_uri?: string;
  /** If set, the token's `token_use` claim must equal it (Cognito: "id"). */
  token_use?: string;
};

/** Who may call the API. Loaded once at startup: from an SSM parameter in
 *  Lambda, or from a local JSON file in development. */
export type AccessConfig = {
  issuers: TrustedIssuer[];
  /** Matched against the machine token's `sub`. */
  allowed_machine_principals: string[];
  /** Matched (case-insensitively) against the human token's `email`. */
  allowed_human_emails: string[];
};

const accessConfigSchema = {
  type: "object",
  additionalProperties: false,
  required: ["issuers", "allowed_machine_principals", "allowed_human_emails"],
  properties: {
    issuers: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "kind", "issuer", "audience", "algorithms"],
        properties: {
          name: { type: "string", minLength: 1 },
          kind: { enum: ["machine", "human"] },
          issuer: { type: "string", minLength: 1 },
          audience: { type: "string", minLength: 1 },
          algorithms: {
            type: "array",
            minItems: 1,
            uniqueItems: true,
            items: { enum: SIGNING_ALGORITHMS },
          },
          jwks_uri: { type: "string", minLength: 1 },
          token_use: { type: "string", minLength: 1 },
        },
      },
    },
    allowed_machine_principals: { type: "array", items: { type: "string" } },
    allowed_human_emails: { type: "array", items: { type: "string" } },
  },
} as const;

const validate = new Ajv({ allErrors: true }).compile(accessConfigSchema);

/** Validate and normalize raw config. Fails fast: a bad allowlist should stop
 *  the process at startup, not surface as 403s later. */
export const parseAccessConfig = (raw: unknown): AccessConfig => {
  if (!validate(raw)) {
    const details = JSON.stringify(validate.errors);
    throw new Error(`Invalid access config: ${details}`);
  }
  const config = raw as AccessConfig;
  return {
    ...config,
    allowed_human_emails: config.allowed_human_emails.map((e) =>
      e.toLowerCase(),
    ),
  };
};

/** Load from an SSM parameter (SecureString JSON). Used by the Lambda entrypoint. */
export const loadAccessConfigFromSsm = async (
  ssmClient: SSMClient,
  parameterName: string,
): Promise<AccessConfig> => {
  const response = await ssmClient.send(
    new GetParameterCommand({ Name: parameterName, WithDecryption: true }),
  );
  const value = response.Parameter?.Value;
  if (!value) {
    throw new Error(`SSM parameter ${parameterName} is empty or missing`);
  }
  return parseAccessConfig(JSON.parse(value));
};

/** Load from a JSON file. Used for local development. */
export const loadAccessConfigFromFile = async (
  path: string,
): Promise<AccessConfig> => {
  const value = await readFile(path, "utf8");
  return parseAccessConfig(JSON.parse(value));
};
