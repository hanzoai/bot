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
  Promise.all(
    servers.map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  ),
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

describe("the key cache", () => {
  const second = 1000;
  const minute = 60 * second;

  function cache(...entries: unknown[]) {
    const state = {
      calls: 0,
      down: false,
      entries,
      gate: null as Promise<void> | null,
      malformed: false,
      time: 1_700_000_000_000,
    };
    const fetchImpl = (async () => {
      state.calls += 1;
      if (state.gate) {
        await state.gate;
      }
      if (state.down) {
        return new Response("down", { status: 503 });
      }
      if (state.malformed) {
        return Response.json({ error: "not a key set" });
      }
      return Response.json({ keys: state.entries });
    }) as typeof fetch;
    const keys = new Keys("https://keys.test/jwks", { fetch: fetchImpl, now: () => state.time });
    return { keys, state };
  }

  it("holds the set for its TTL and does not read again for a kid it has", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.time += 9 * minute;
    expect(await keys.resolve("k1")).toHaveLength(1);
    expect(state.calls).toBe(1);
  });

  it("reads again for an unknown kid at most once per floor, whether or not the read worked", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("k2")).toEqual([]);
    expect(state.calls).toBe(1);
    state.time += 9 * second;
    expect(await keys.resolve("k2")).toEqual([]);
    expect(await keys.resolve("k3")).toEqual([]);
    expect(state.calls).toBe(1);
    state.entries.push(publicJWK("k2", stranger.publicKey));
    state.time += second;
    expect(await keys.resolve("k2")).toHaveLength(1);
    expect(state.calls).toBe(2);

    const failing = cache();
    failing.state.down = true;
    expect(await failing.keys.resolve("k1")).toEqual([]);
    expect(await failing.keys.resolve("k1")).toEqual([]);
    expect(failing.state.calls).toBe(1);
    failing.state.time += 10 * second;
    await failing.keys.resolve("k1");
    expect(failing.state.calls).toBe(2);
  });

  it("reads once for any number of concurrent requests for an unknown kid", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    let release = () => {};
    state.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = Array.from({ length: 8 }, (_, i) => keys.resolve(`unknown-${i}`));
    await Promise.resolve();
    release();
    expect(await Promise.all(pending)).toEqual(Array.from({ length: 8 }, () => []));
    expect(state.calls).toBe(1);
  });

  it("stops trusting a key the issuer stopped publishing once the set is read again", async () => {
    const { keys, state } = cache(
      publicJWK("k1", signer.publicKey),
      publicJWK("k2", stranger.publicKey),
    );
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.entries = [publicJWK("k2", stranger.publicKey)];
    state.time += 11 * minute;
    expect(await keys.resolve("k1")).toEqual([]);
    expect(await keys.resolve("k2")).toHaveLength(1);
  });

  it("keeps the old set through a failed read, but only until it is an hour old", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.down = true;
    state.time += 11 * minute;
    expect(await keys.resolve("k1")).toHaveLength(1);
    expect(state.calls).toBe(2);
    state.time += 40 * minute;
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.time += 10 * minute;
    expect(await keys.resolve("k1")).toEqual([]);
    state.down = false;
    state.time += 10 * second;
    expect(await keys.resolve("k1")).toHaveLength(1);
  });

  it("treats a reply that is not a key set as a failed read", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.malformed = true;
    state.time += 11 * minute;
    expect(await keys.resolve("k1")).toHaveLength(1);
  });

  it("keeps the held set when a 200 holds no usable key, counting it as a failed read for the hour", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("k1")).toHaveLength(1);
    state.entries = [];
    state.time += 11 * minute;
    expect(await keys.resolve("k1")).toHaveLength(1);
    expect(state.calls).toBe(2);
    state.entries = [{ alg: "RS256", kid: "k1", kty: "RSA", n: "AQAB", e: "AQAB" }];
    state.time += 11 * second;
    expect(await keys.resolve("k1")).toHaveLength(1);
    expect(state.calls).toBe(3);
    state.time += 50 * minute;
    expect(await keys.resolve("k1")).toEqual([]);
    state.entries = [publicJWK("k1", signer.publicKey)];
    state.time += 11 * second;
    expect(await keys.resolve("k1")).toHaveLength(1);
  });

  it("does not trust a first read that holds no usable key", async () => {
    const { keys } = cache();
    expect(await keys.resolve("k1")).toEqual([]);
  });

  it("resolves an empty kid to nothing without reading", async () => {
    const { keys, state } = cache(publicJWK("k1", signer.publicKey));
    expect(await keys.resolve("")).toEqual([]);
    expect(state.calls).toBe(0);
  });
});

/** A loopback server answering with `handler`; returns the URL to read. */
async function serveWith(handler: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/jwks`;
}

describe("the key set fetch", () => {
  const published = JSON.stringify({ keys: [publicJWK("k1", signer.publicKey)] });

  it("asks the transport to fail on a redirect", async () => {
    const seen: (RequestInit | undefined)[] = [];
    const keys = new Keys("https://keys.test/jwks", {
      fetch: (async (_input: unknown, init?: RequestInit) => {
        seen.push(init);
        return Response.json({ keys: [publicJWK("k1", signer.publicKey)] });
      }) as typeof fetch,
    });
    expect(await keys.resolve("k1")).toHaveLength(1);
    expect(seen[0]?.redirect).toBe("error");
  });

  it("takes no key from a URL that redirects, and never visits where it points", async () => {
    let visited = 0;
    const target = await serveWith((_req, res) => {
      visited += 1;
      res.writeHead(200, { "Content-Type": "application/json" }).end(published);
    });
    const redirecting = await serveWith((_req, res) => {
      res.writeHead(302, { Location: target }).end();
    });
    expect(await new Keys(redirecting).resolve("k1")).toEqual([]);
    expect(visited).toBe(0);
    expect(await new Keys(target).resolve("k1")).toHaveLength(1);
  });

  it("stops reading at 1 MiB: a body that never ends yields no keys and the connection is dropped", async () => {
    let sent = 0;
    let dropped!: () => void;
    const closed = new Promise<void>((resolve) => (dropped = resolve));
    const uri = await serveWith((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      const timer = setInterval(() => {
        if (!res.destroyed) {
          sent += chunk.length;
          res.write(chunk);
        }
      }, 0);
      res.on("close", () => {
        clearInterval(timer);
        dropped();
      });
    });
    expect(await new Keys(uri).resolve("k1")).toEqual([]);
    await closed;
    expect(sent).toBeGreaterThan(1 << 20);
    expect(sent).toBeLessThan(16 << 20);
  });

  it("refuses a body whose declared length is over the cap without reading it", async () => {
    const big = JSON.stringify({ keys: [], pad: "x".repeat((1 << 20) + 1) });
    const uri = await serveWith((_req, res) => {
      res
        .writeHead(200, { "Content-Length": Buffer.byteLength(big), "Content-Type": "application/json" })
        .end(big);
    });
    expect(await new Keys(uri).resolve("k1")).toEqual([]);
  });

  it("reads a set that fits", async () => {
    const uri = await serveWith((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(published);
    });
    expect(await new Keys(uri).resolve("k1")).toHaveLength(1);
  });
});
