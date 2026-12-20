import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import {
  keypair,
  mint,
  publicJWK,
  signatureOf,
  withSignature,
} from "../test-helpers/iam-mldsa.js";
import { Keys, TokenError, verify } from "./mldsa-jws.js";

const rules = { clockTolerance: 30, issuer: ["https://hanzo.id"] };
const now = () => Math.floor(Date.now() / 1000);
const claims = (over: Record<string, unknown> = {}) => ({
  exp: now() + 300,
  iss: "https://hanzo.id",
  sub: "u",
  ...over,
});

const signer = keypair();
const stranger = keypair();
const servers: Server[] = [];

/** Keys for a JWKS holding exactly `entries`, served on loopback. */
async function keysFor(...entries: unknown[]): Promise<Keys> {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ keys: entries }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return new Keys(`http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`);
}

afterAll(() =>
  Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve())))),
);

describe("an ML-DSA-65 token", () => {
  it("is accepted through a published AKP key and returns its claims", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    const out = await verify(mint(signer.secretKey, claims({ owner: "acme" })), keys, rules);
    expect(out.sub).toBe("u");
    expect(out.owner).toBe("acme");
  });

  it("is refused when a key the JWKS never published signed it", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    await expect(verify(mint(stranger.secretKey, claims()), keys, rules)).rejects.toThrow(
      TokenError,
    );
  });

  it("is refused when the payload was changed after signing", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    const [head, , signature] = mint(signer.secretKey, claims()).split(".");
    const body = Buffer.from(JSON.stringify(claims({ owner: "admin" }))).toString("base64url");
    await expect(verify(`${head}.${body}.${signature}`, keys, rules)).rejects.toThrow(TokenError);
  });

  it("is refused when the signature is one byte short, one byte long, padded or empty", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    const token = mint(signer.secretKey, claims());
    const signature = signatureOf(token);
    expect(signature.length).toBe(3309);
    for (const bad of [
      withSignature(token, signature.slice(0, -1)),
      withSignature(token, new Uint8Array([...signature, 0])),
      withSignature(token, new Uint8Array(0)),
      `${token}=`,
    ]) {
      await expect(verify(bad, keys, rules)).rejects.toThrow(TokenError);
    }
  });

  it("is refused when the signature is bound to a context", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    const bound = mint(signer.secretKey, claims(), { context: new Uint8Array([1]) });
    await expect(verify(bound, keys, rules)).rejects.toThrow(TokenError);
  });

  it("is refused under any other alg, including the retired name", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    for (const alg of [
      "MLDSA65",
      "ML-DSA-44",
      "ML-DSA-87",
      "none",
      "HS256",
      "RS256",
      "ES256",
      "EdDSA",
      "ml-dsa-65",
    ]) {
      const token = mint(signer.secretKey, claims(), { header: { alg } });
      await expect(verify(token, keys, rules)).rejects.toThrow(TokenError);
    }
  });

  it("is refused with no kid, an empty kid, an unknown kid, or a crit header", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    for (const header of [{ kid: undefined }, { kid: "" }, { kid: "other" }, { crit: ["exp"] }]) {
      await expect(verify(mint(signer.secretKey, claims(), { header }), keys, rules)).rejects.toThrow(
        TokenError,
      );
    }
  });

  it("is refused when it is not three segments", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    for (const bad of ["", "a.b", "a.b.c.d"]) {
      await expect(verify(bad, keys, rules)).rejects.toThrow(TokenError);
    }
  });

  it("is held to expiry, not-before and issuer", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey));
    const mintClaims = (over: Record<string, unknown>) => mint(signer.secretKey, claims(over));
    await expect(verify(mintClaims({ exp: now() - 120 }), keys, rules)).rejects.toMatchObject({
      code: "expired",
    });
    await expect(verify(mintClaims({ exp: undefined }), keys, rules)).rejects.toThrow(TokenError);
    await expect(verify(mintClaims({ nbf: now() + 120 }), keys, rules)).rejects.toThrow(TokenError);
    await expect(verify(mintClaims({ nbf: now() + 10 }), keys, rules)).resolves.toBeTruthy();
    await expect(verify(mintClaims({ iss: "https://hanzo.ai/acme" }), keys, rules)).rejects.toThrow(
      TokenError,
    );
    await expect(verify(mintClaims({ iss: undefined }), keys, rules)).rejects.toThrow(TokenError);
  });
});

describe("a JWK that is not an ML-DSA-65 AKP signing key resolves to no key", () => {
  const mutations: [string, Record<string, unknown>][] = [
    ["retired kty MLDSA", { kty: "MLDSA" }],
    ["kty OKP", { kty: "OKP" }],
    ["kty RSA", { kty: "RSA" }],
    ["no alg", { alg: undefined }],
    ["retired alg MLDSA65", { alg: "MLDSA65" }],
    ["alg ML-DSA-44", { alg: "ML-DSA-44" }],
    ["use enc", { use: "enc" }],
    ["pub padded", { pub: `${Buffer.from(signer.publicKey).toString("base64url")}=` }],
    ["no pub", { pub: undefined }],
    ["retired field x", { pub: undefined, x: Buffer.from(signer.publicKey).toString("base64url") }],
  ];

  for (const [name, over] of mutations) {
    it(`refuses ${name}`, async () => {
      const keys = await keysFor(publicJWK("k1", signer.publicKey, over));
      await expect(verify(mint(signer.secretKey, claims()), keys, rules)).rejects.toThrow(
        TokenError,
      );
    });
  }

  it("refuses a pub one byte short and one byte long", async () => {
    for (const pub of [signer.publicKey.slice(0, -1), new Uint8Array([...signer.publicKey, 0])]) {
      const keys = await keysFor(publicJWK("k1", pub));
      await expect(verify(mint(signer.secretKey, claims()), keys, rules)).rejects.toThrow(
        TokenError,
      );
    }
  });

  it("skips the bad entry and still serves its good sibling", async () => {
    const keys = await keysFor(
      { kty: "RSA", alg: "RS256", kid: "k0", n: "AQAB", e: "AQAB" },
      publicJWK("k1", signer.publicKey, { kty: "MLDSA" }),
      publicJWK("k1", signer.publicKey),
    );
    await expect(verify(mint(signer.secretKey, claims()), keys, rules)).resolves.toBeTruthy();
  });

  it("accepts a key with no use", async () => {
    const keys = await keysFor(publicJWK("k1", signer.publicKey, { use: undefined }));
    await expect(verify(mint(signer.secretKey, claims()), keys, rules)).resolves.toBeTruthy();
  });
});
