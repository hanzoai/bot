import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keypair, mint, publicJWK } from "../test-helpers/iam-mldsa.js";
import { clearJwksCache, validateIamToken } from "./auth-iam.js";

// validateIamToken against a JWKS this test serves and tokens shaped the way
// hanzoai/iam mints them: `owner` is the org of the APP signed in through, the
// person's tenancy is `orgs` (home first), and a client_credentials token carries
// type "application" and no membership.

let server: Server;
let issuer = "";
const signer = keypair();

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url === "/v1/iam/.well-known/jwks" ? { keys: [publicJWK("k1", signer.publicKey)] } : {},
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clearJwksCache();
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const config = () => ({ serverUrl: `${issuer}/`, clientId: "hanzo-bot", orgName: "hanzo" });

function sign(
  claims: Record<string, unknown>,
  opts: { iss?: string; aud?: string; exp?: number; secretKey?: Uint8Array } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  return mint(opts.secretKey ?? signer.secretKey, {
    ...claims,
    iss: opts.iss ?? issuer,
    aud: opts.aud ?? "hanzo-bot",
    iat: now,
    exp: opts.exp ?? now + 300,
  });
}

describe("validateIamToken", () => {
  it("a person acts in their home org and may name any org of their membership", async () => {
    const r = await validateIamToken(
      await sign({
        sub: "0b5e-uuid",
        owner: "hanzo",
        orgs: [{ org: "acme", role: "owner" }, { org: "globex" }],
      }),
      config(),
    );
    expect(r).toMatchObject({
      ok: true,
      userId: "0b5e-uuid",
      owner: "acme",
      orgIds: ["acme", "globex"],
    });
  });

  it("a person whose token states no membership acts in no org — never the app's, never orgName", async () => {
    const r = await validateIamToken(await sign({ sub: "u-1", owner: "hanzo" }), config());
    expect(r.ok).toBe(true);
    expect(r.ok && r.owner).toBeUndefined();
    expect(r.ok && r.orgIds).toEqual([]);
  });

  it("an application token acts in its own org", async () => {
    const r = await validateIamToken(
      await sign({ owner: "acme", name: "acme-ci", type: "application" }),
      config(),
    );
    expect(r).toMatchObject({ ok: true, userId: "acme/acme-ci", owner: "acme", orgIds: ["acme"] });
  });

  it("the org of the app a person signed in through is not theirs, even when it is admin", async () => {
    const r = await validateIamToken(
      await sign({ sub: "u-2", owner: "admin", orgs: [{ org: "acme" }] }),
      config(),
    );
    expect(r.ok && r.owner).toBe("acme");
    expect(r.ok && r.orgIds).not.toContain("admin");
  });

  it("the issuer is pinned: another brand's token on the same keys is refused", async () => {
    const r = await validateIamToken(
      await sign({ sub: "u-3", orgs: [{ org: "acme" }] }, { iss: "https://lux.id" }),
      config(),
    );
    expect(r).toEqual({ ok: false, reason: "iam_signature_invalid" });
  });

  it("the platform's issuers, when the config names both, pass; an organization's issuer never does", async () => {
    const both = {
      ...config(),
      serverUrl: "https://hanzo.ai",
      issuers: ["https://hanzo.id"],
      jwksUrl: `${issuer}/v1/iam/.well-known/jwks`,
    };
    for (const iss of ["https://hanzo.ai", "https://hanzo.id"]) {
      const r = await validateIamToken(
        await sign({ sub: "u-5", orgs: [{ org: "acme" }] }, { iss }),
        both,
      );
      expect(r.ok && r.owner).toBe("acme");
    }
    for (const iss of [
      "https://hanzo.ai/acme",
      "https://hanzo.ai/",
      "https://hanzo.ai.evil.test",
      "http://hanzo.ai",
    ]) {
      const r = await validateIamToken(
        await sign({ sub: "u-5", orgs: [{ org: "acme" }] }, { iss }),
        both,
      );
      expect(r).toEqual({ ok: false, reason: "iam_signature_invalid" });
    }
    const one = { ...both, issuers: undefined };
    expect(
      await validateIamToken(
        await sign({ sub: "u-6", orgs: [{ org: "acme" }] }, { iss: "https://hanzo.id" }),
        one,
      ),
    ).toEqual({ ok: false, reason: "iam_signature_invalid" });
  });

  it("the audience is the minting app's and not a gate — a token cloud relays still validates", async () => {
    const r = await validateIamToken(
      await sign({ sub: "u-4", orgs: [{ org: "acme" }] }, { aud: "hanzo-console" }),
      config(),
    );
    expect(r.ok && r.owner).toBe("acme");
  });

  it("an expired token, a foreign signature and a non-token are refused", async () => {
    expect(
      await validateIamToken(await sign({ sub: "u", orgs: [{ org: "a" }] }, { exp: 1 }), config()),
    ).toEqual({ ok: false, reason: "iam_token_expired" });
    const forged = sign({ sub: "u", orgs: [{ org: "a" }] }, { secretKey: keypair().secretKey });
    expect(await validateIamToken(forged, config())).toEqual({
      ok: false,
      reason: "iam_signature_invalid",
    });
    expect((await validateIamToken("not-a-jwt", config())).ok).toBe(false);
  });

  it("a token with no expiry is refused, however it is signed", async () => {
    const now = Math.floor(Date.now() / 1000);
    const forever = mint(signer.secretKey, { sub: "u", orgs: [{ org: "a" }], iss: issuer, iat: now });
    expect(await validateIamToken(forever, config())).toEqual({
      ok: false,
      reason: "iam_signature_invalid",
    });
  });

  it("an RS256, ES256 or EdDSA token is refused whatever key signed it", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const alg of ["RS256", "ES256", "EdDSA", "HS256", "none"]) {
      const head = Buffer.from(JSON.stringify({ alg, kid: "k1", typ: "JWT" })).toString("base64url");
      const body = Buffer.from(
        JSON.stringify({ sub: "u", orgs: [{ org: "a" }], iss: issuer, exp: now + 300 }),
      ).toString("base64url");
      const sig = Buffer.alloc(alg === "none" ? 0 : 256, 1).toString("base64url");
      expect(await validateIamToken(`${head}.${body}.${sig}`, config())).toEqual({
        ok: false,
        reason: "iam_signature_invalid",
      });
    }
  });
});
