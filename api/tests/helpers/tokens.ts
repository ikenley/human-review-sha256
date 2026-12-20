import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWTPayload,
  SignJWT,
} from "jose";
import type { TrustedIssuer } from "../../src/config/AccessConfig.ts";

export const MACHINE_ISSUER: TrustedIssuer = {
  name: "test-sts",
  kind: "machine",
  issuer: "https://sts.test.example",
  audience: "human-review",
  algorithms: ["ES384"],
};

export const HUMAN_ISSUER: TrustedIssuer = {
  name: "test-auth-service",
  kind: "human",
  issuer: "https://cognito.test.example/us-east-1_test",
  audience: "test-client-id",
  algorithms: ["RS256"],
  token_use: "id",
};

export const TRUSTED_ISSUERS = [MACHINE_ISSUER, HUMAN_ISSUER];

type Key = Awaited<ReturnType<typeof generateKeyPair>>;
type SigningKey = { alg: "ES384" | "RS256"; kid: string; pair: Key };

/**
 * Real signing keys, held in memory, one per algorithm the issuers use (as
 * STS and Cognito do). Tests verify tokens through the same jose code path
 * as production; only the key source differs (a local JWKS instead of a
 * fetched one).
 */
const keyFor = async (alg: SigningKey["alg"]): Promise<SigningKey> => ({
  alg,
  kid: `test-${alg}`,
  pair: await generateKeyPair(alg),
});

const keys = { ES384: await keyFor("ES384"), RS256: await keyFor("RS256") };
const attackerKeys = {
  ES384: await keyFor("ES384"),
  RS256: await keyFor("RS256"),
};

// One JWKS holds both trusted keys, so a token signed with the "wrong" but
// trusted key is stopped only by the issuer's algorithm pin.
export const localJwks = createLocalJWKSet({
  keys: await Promise.all(
    Object.values(keys).map(async ({ alg, kid, pair }) => ({
      ...(await exportJWK(pair.publicKey)),
      kid,
      alg,
    })),
  ),
});

type SignOptions = {
  claims?: JWTPayload & Record<string, unknown>;
  expiresIn?: string | number;
  /** Sign with a key that isn't in the trusted JWKS. */
  untrustedKey?: boolean;
  /** Sign with a trusted key whose algorithm this issuer doesn't allow. */
  disallowedAlgorithm?: boolean;
};

const sign = async (
  issuer: TrustedIssuer,
  {
    claims = {},
    expiresIn = "5m",
    untrustedKey = false,
    disallowedAlgorithm = false,
  }: SignOptions,
) => {
  const allowed = issuer.algorithms[0] as SigningKey["alg"];
  const alg = disallowedAlgorithm
    ? allowed === "ES384"
      ? "RS256"
      : "ES384"
    : allowed;
  const { kid, pair } = (untrustedKey ? attackerKeys : keys)[alg];
  return new SignJWT(claims)
    .setProtectedHeader({ alg, kid })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(pair.privateKey);
};

export const machineToken = (sub: string, options: SignOptions = {}) =>
  sign(MACHINE_ISSUER, {
    ...options,
    claims: { sub, ...options.claims },
  });

export const humanToken = (
  email: string,
  options: SignOptions & { sub?: string } = {},
) =>
  sign(HUMAN_ISSUER, {
    ...options,
    claims: {
      sub: options.sub ?? `user-${email}`,
      email,
      token_use: "id",
      ...options.claims,
    },
  });

export const bearer = (token: string) => `Bearer ${token}`;
