import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";

// The one place the tests make ML-DSA-65 keys and the tokens and JWK that go with them,
// shaped the way hanzoai/iam issues them. Every key is random per run.

const b64 = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString("base64url");

export type SigningKey = { publicKey: Uint8Array; secretKey: Uint8Array };

export function keypair(): SigningKey {
  return ml_dsa65.keygen();
}

/** The published form of a verification key. `over` mutates it for the refusal tables. */
export function publicJWK(
  kid: string,
  publicKey: Uint8Array,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return { alg: "ML-DSA-65", kid, kty: "AKP", pub: b64(publicKey), use: "sig", ...over };
}

/** A compact JWS over `claims`. `header` overrides the header; `context` binds the signature to a context. */
export function mint(
  secretKey: Uint8Array,
  claims: Record<string, unknown>,
  options: { context?: Uint8Array; header?: Record<string, unknown> } = {},
): string {
  const head = b64(JSON.stringify({ alg: "ML-DSA-65", kid: "k1", typ: "JWT", ...options.header }));
  const body = b64(JSON.stringify(claims));
  const signature = ml_dsa65.sign(
    new TextEncoder().encode(`${head}.${body}`),
    secretKey,
    options.context ? { context: options.context } : undefined,
  );
  return `${head}.${body}.${b64(signature)}`;
}

/** Replace the signature segment with `bytes`. */
export function withSignature(token: string, bytes: Uint8Array): string {
  const [head, body] = token.split(".");
  return `${head}.${body}.${b64(bytes)}`;
}

export function signatureOf(token: string): Uint8Array {
  return new Uint8Array(Buffer.from(token.split(".")[2] ?? "", "base64url"));
}
