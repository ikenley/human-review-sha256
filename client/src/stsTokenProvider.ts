import { GetWebIdentityTokenCommand, STSClient } from "@aws-sdk/client-sts";

/** Returns a bearer token for the HumanReview API. */
export type TokenProvider = () => Promise<string>;

export type StsTokenProviderOptions = {
  /** Must match the audience the API trusts for the STS issuer. */
  audience?: string;
  /** Token lifetime, 60–3600. Default 300 (STS's default). */
  durationSeconds?: number;
  /** Default ES384. Use RS256 only for a verifier that can't handle ECDSA;
   *  the API's STS issuer must list whichever you choose in `algorithms`. */
  signingAlgorithm?: "RS256" | "ES384";
  /** Fetch a new token this long before the cached one expires. Default 60. */
  refreshMarginSeconds?: number;
  /** Bring your own client (e.g. a specific region). SDK v3 uses regional
   *  STS endpoints, which GetWebIdentityToken requires. */
  stsClient?: Pick<STSClient, "send">;
  /** Clock, for tests. */
  now?: () => number;
};

/**
 * A TokenProvider backed by STS GetWebIdentityToken (IAM outbound identity
 * federation). The caller's IAM role needs `sts:GetWebIdentityToken`, and the
 * account needs outbound federation enabled.
 *
 * Tokens are cached until shortly before they expire, and concurrent callers
 * share one in-flight request.
 */
export const stsTokenProvider = ({
  audience = "human-review",
  durationSeconds = 300,
  signingAlgorithm = "ES384",
  refreshMarginSeconds = 60,
  stsClient = new STSClient({}),
  now = Date.now,
}: StsTokenProviderOptions = {}): TokenProvider => {
  let cached: { token: string; refreshAt: number } | null = null;
  let inFlight: Promise<string> | null = null;

  const fetchToken = async () => {
    const response = await stsClient.send(
      new GetWebIdentityTokenCommand({
        Audience: [audience],
        DurationSeconds: durationSeconds,
        SigningAlgorithm: signingAlgorithm,
      }),
    );
    const token = response.WebIdentityToken;
    if (!token) {
      throw new Error("STS GetWebIdentityToken returned no token");
    }
    const expiresAt =
      response.Expiration?.getTime() ?? now() + durationSeconds * 1000;
    cached = { token, refreshAt: expiresAt - refreshMarginSeconds * 1000 };
    return token;
  };

  return async () => {
    if (cached && now() < cached.refreshAt) {
      return cached.token;
    }
    inFlight ??= fetchToken().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
};
