import { decodeJwt, jwtVerify } from "jose";
import type winston from "winston";
import type { ApiCradle } from "../container/Cradle.ts";
import { unauthorized } from "../middleware/HttpException.ts";
import type IssuerRegistry from "./IssuerRegistry.ts";
import type { Principal } from "./Principal.ts";

/** Verifies a bearer token against whichever trusted issuer minted it. */
export default class JwtValidationService {
  private logger: winston.Logger;
  protected issuerRegistry: IssuerRegistry;

  constructor({ loggerProvider, issuerRegistry }: ApiCradle) {
    this.issuerRegistry = issuerRegistry;
    this.logger = loggerProvider.provide("JwtValidationService");
  }

  /** Validates an `Authorization: Bearer <jwt>` header value. */
  public async validate(authHeader: string | undefined): Promise<Principal> {
    const match = authHeader?.match(/^Bearer\s+(\S+)$/i);
    if (!match) {
      throw unauthorized();
    }
    const token = match[1];

    // The unverified `iss` only selects which keys and rules to verify with;
    // jwtVerify then checks the signature and re-checks `iss` itself.
    let iss: string | undefined;
    try {
      iss = decodeJwt(token).iss;
    } catch {
      throw unauthorized();
    }
    const entry = iss ? this.issuerRegistry.get(iss) : null;
    if (!entry) {
      this.logger.info("Untrusted issuer", { iss });
      throw unauthorized();
    }
    const { issuer, getKey } = entry;

    try {
      const { payload } = await jwtVerify(token, getKey, {
        issuer: issuer.issuer,
        audience: issuer.audience,
        algorithms: issuer.algorithms,
        requiredClaims: ["sub", "exp"],
      });

      if (issuer.token_use && payload.token_use !== issuer.token_use) {
        throw new Error(`token_use must be ${issuer.token_use}`);
      }

      const email =
        typeof payload.email === "string" ? payload.email.toLowerCase() : null;
      if (issuer.kind === "human" && !email) {
        throw new Error("human token has no email claim");
      }

      return {
        kind: issuer.kind,
        id: payload.sub as string,
        email,
        issuerName: issuer.name,
      };
    } catch (e: any) {
      this.logger.info("Invalid jwt", {
        issuer: issuer.name,
        error: e?.message,
      });
      throw unauthorized();
    }
  }
}
