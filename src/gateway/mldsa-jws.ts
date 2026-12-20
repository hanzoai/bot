import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

/**
 * ML-DSA-65 as the JOSE signature of every token Hanzo IAM issues
 * (draft-ietf-cose-dilithium, "ML-DSA for JOSE and COSE").
 *
 * The JWS `alg` is "ML-DSA-65" and the header names a `kid`. The signature is
 * pure FIPS 204 ML-DSA-65 over ASCII(b64url(header) "." b64url(payload)) with an
 * empty context, exactly 3309 bytes. The key is an AKP JWK: `kty` "AKP", `alg`
 * "ML-DSA-65", `pub` the base64url 1952-byte public key.
 */

const ALG = "ML-DSA-65";
const KTY = "AKP";
const PUBLIC_KEY_BYTES = 1952;
const SIGNATURE_BYTES = 3309;
const MAX_JWKS_BYTES = 1 << 20;
/** How long a fetched key set is served before it is read again. */
const KEYS_TTL_MS = 10 * 60 * 1000;
/** The least time between two reads of the key set, so an unknown `kid` cannot drive the fetch rate. */
const KEYS_COOLDOWN_MS = 30 * 1000;
const FETCH_TIMEOUT_MS = 5000;

export class TokenError extends Error {
  constructor(
    message: string,
    readonly code?: "expired",
  ) {
    super(message);
  }
}

/** The rules a verified token must also meet. */
export type Rules = {
  /** Seconds of clock skew tolerated on `exp` and `nbf`. */
  clockTolerance?: number;
  issuer: string[];
};

function decode(segment: string): Uint8Array {
  const bytes = Buffer.from(segment, "base64url");
  // Unpadded base64url, canonical: anything else is a second spelling of the same bytes.
  if (bytes.toString("base64url") !== segment) {
    throw new TokenError("segment is not canonical unpadded base64url");
  }
  return new Uint8Array(bytes);
}

function record(segment: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(decode(segment)).toString("utf8"));
  } catch {
    throw new TokenError("segment is not JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TokenError("segment is not a JSON object");
  }
  return value as Record<string, unknown>;
}

/**
 * The verification keys a JWKS publishes, by `kid`. An entry that is not an
 * ML-DSA-65 AKP signing key with a well-formed `pub` is skipped; it never fails
 * the set.
 */
export function publicKeys(jwks: unknown): Map<string, Uint8Array[]> {
  const out = new Map<string, Uint8Array[]>();
  const entries = (jwks as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(entries)) {
    return out;
  }
  for (const entry of entries as Record<string, unknown>[]) {
    if (entry === null || typeof entry !== "object") {
      continue;
    }
    const { alg, kid, kty, pub, use } = entry;
    if (
      kty !== KTY ||
      alg !== ALG ||
      typeof kid !== "string" ||
      kid === "" ||
      typeof pub !== "string"
    ) {
      continue;
    }
    if (use !== undefined && use !== "" && use !== "sig") {
      continue;
    }
    let key: Uint8Array;
    try {
      key = decode(pub);
    } catch {
      continue;
    }
    if (key.length === PUBLIC_KEY_BYTES) {
      out.set(kid, [...(out.get(kid) ?? []), key]);
    }
  }
  return out;
}

/** A JWKS URL's signing keys, read at most once per cooldown and served stale if the read fails. */
export class Keys {
  #byKid = new Map<string, Uint8Array[]>();
  #fetched = 0;
  #inflight: Promise<void> | null = null;
  #read = 0;
  readonly #uri: string;

  constructor(uri: string) {
    this.#uri = uri;
  }

  async resolve(kid: string): Promise<Uint8Array[]> {
    const now = Date.now();
    const fresh = this.#fetched !== 0 && now - this.#fetched < KEYS_TTL_MS;
    if (!(fresh && this.#byKid.has(kid)) && now - this.#read >= KEYS_COOLDOWN_MS) {
      this.#read = now;
      this.#inflight ??= this.#fetch().finally(() => {
        this.#inflight = null;
      });
    }
    await this.#inflight;
    return this.#byKid.get(kid) ?? [];
  }

  async #fetch(): Promise<void> {
    try {
      const response = await fetch(this.#uri, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!response.ok) {
        return;
      }
      const body = await response.text();
      if (body.length > MAX_JWKS_BYTES) {
        return;
      }
      const keys = publicKeys(JSON.parse(body));
      if (keys.size > 0) {
        this.#byKid = keys;
        this.#fetched = Date.now();
      }
    } catch {
      // The set already held keeps serving: a rotation is additive, so a failed read costs one retry.
    }
  }
}

/** The `alg` the token's header names, or undefined when the header is not one. */
export function headerAlg(token: string): string | undefined {
  try {
    const alg = record(token.split(".")[0] ?? "").alg;
    return typeof alg === "string" ? alg : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Verify a compact JWS signed ML-DSA-65 and return its claims. Throws a
 * TokenError for anything that is not exactly that: another `alg`, no `kid`, a
 * signature of the wrong length or that no published key under the `kid`
 * verifies, a wrong issuer, a token that is expired (code "expired") or not yet valid.
 */
export async function verify(
  token: string,
  keys: Keys,
  rules: Rules,
): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new TokenError("not a compact JWS");
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts as [string, string, string];
  const header = record(encodedHeader);
  if (header.alg !== ALG) {
    throw new TokenError("alg is not ML-DSA-65");
  }
  if ("crit" in header) {
    throw new TokenError("critical header parameters are not supported");
  }
  const kid = header.kid;
  if (typeof kid !== "string" || kid === "") {
    throw new TokenError("token names no key id");
  }
  const signature = decode(encodedSignature);
  if (signature.length !== SIGNATURE_BYTES) {
    throw new TokenError("signature is not 3309 bytes");
  }
  const message = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
  const candidates = await keys.resolve(kid);
  if (!candidates.some((key) => ml_dsa65.verify(signature, message, key))) {
    throw new TokenError("no published key under the kid verifies the signature");
  }

  const claims = record(encodedPayload);
  const now = Date.now() / 1000;
  const tolerance = rules.clockTolerance ?? 0;
  if (typeof claims.exp !== "number") {
    throw new TokenError("token carries no exp");
  }
  if (claims.exp <= now - tolerance) {
    throw new TokenError("token is expired", "expired");
  }
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || claims.nbf > now + tolerance)) {
    throw new TokenError("token is not yet valid");
  }
  if (typeof claims.iss !== "string" || !rules.issuer.includes(claims.iss)) {
    throw new TokenError("issuer is not trusted");
  }
  return claims;
}
