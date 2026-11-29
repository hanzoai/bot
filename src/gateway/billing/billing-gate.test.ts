/**
 * Tests for the billing gate.
 *
 * The gate grants no credit of its own: it reads the org's balance and
 * subscription from Commerce. Paid usage is served while the balance is above
 * zero or a subscription is active; the free plan's own models are served at
 * zero balance (CLAUDE.md, Billing Flow). What an account starts with is
 * Commerce's to set, so the balances below are arbitrary.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBillingAllowance } from "./billing-gate.js";
import * as client from "./iam-billing-client.js";

const IAM_CONFIG = {
  mode: "iam" as const,
  serverUrl: "https://hanzo.ai",
  clientId: "bot",
  orgName: "hanzo",
  appName: "bot",
  jwksUrl: "http://iam.hanzo.svc/.well-known/jwks",
};

const TENANT = {
  orgId: "user-test-1",
  userId: "user-test-1",
  userName: "test@example.com",
};

function mockBalance(cents: number) {
  vi.spyOn(client, "getBalance").mockResolvedValue(cents);
}

function mockSubscription(active: boolean) {
  return vi.spyOn(client, "getSubscriptionStatus").mockResolvedValue({
    active,
    subscription: active ? { id: "sub-1", status: "active" } : null,
    plan: active ? { id: "plan-pro", name: "Pro" } : null,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  client.resetBillingClient();
  vi.restoreAllMocks();
});

describe("checkBillingAllowance — balance and subscription", () => {
  it("allows a positive balance with no subscription and no card", async () => {
    mockBalance(500); // any balance above zero
    mockSubscription(false);

    const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });

    expect(result.allowed).toBe(true);
  });

  it("blocks when credit is exhausted and no subscription", async () => {
    mockBalance(0);
    mockSubscription(false);

    const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });

    expect(result).toMatchObject({ allowed: false, code: "payment_required" });
    expect((result as { reason: string }).reason).toMatch(/insufficient funds/i);
  });

  it("allows paid subscribers even with zero credit balance", async () => {
    mockBalance(0);
    mockSubscription(true);

    const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });

    expect(result.allowed).toBe(true);
  });

  it("reads the tenant org's balance and skips subscriptions when funded", async () => {
    mockBalance(100);
    const subs = mockSubscription(true);

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: { ...TENANT, orgId: "acme" },
      token: "user-jwt",
    });

    expect(result.allowed).toBe(true);
    expect(client.getBalance).toHaveBeenCalledWith(IAM_CONFIG, "acme", "user-jwt");
    expect(subs).not.toHaveBeenCalled();
  });

  it("refuses an org the gateway is not granted, even in warn mode", async () => {
    vi.stubEnv("BILLING_GATE_MODE", "warn");
    vi.spyOn(client, "getBalance").mockRejectedValue(
      new client.OrgNotGrantedError("user-test-1", "hanzo"),
    );

    const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });

    expect(result.allowed).toBe(false);
    expect((result as { reason: string }).reason).toMatch(/not authorized/i);
  });

  it("no role passes without a plan read: an admin's org is metered like any other", async () => {
    const admin = { ...TENANT, orgId: "admin", userName: "z@hanzo.ai" };
    vi.spyOn(client, "getTier").mockResolvedValue({ name: "pro", allowedModels: ["*"] });

    mockBalance(5000);
    const funded = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: admin,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: true,
    });
    expect(funded).toMatchObject({ allowed: true });

    mockBalance(0);
    mockSubscription(false);
    const empty = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: admin,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: true,
    });
    expect(empty).toMatchObject({ allowed: false, code: "payment_required" });
  });

  it("refuses a model the plan does not name, and says which", async () => {
    mockBalance(500);
    vi.spyOn(client, "getTier").mockResolvedValue({ name: "free", allowedModels: ["enso"] });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: true,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: "model_not_in_plan",
      model: "hanzo/zen6",
    });
  });

  it("serves the free plan's own models at zero balance", async () => {
    mockBalance(0);
    mockSubscription(false);
    vi.spyOn(client, "getTier").mockResolvedValue({
      name: "free",
      allowedModels: ["enso", "enso-auto"],
    });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/enso-auto",
      named: true,
    });

    expect(result).toMatchObject({ allowed: true });
    expect(result).not.toHaveProperty("model");
  });

  it("refuses a paid model to a free account at zero balance, as outside the plan", async () => {
    mockBalance(0);
    mockSubscription(false);
    vi.spyOn(client, "getTier").mockResolvedValue({
      name: "free",
      allowedModels: ["enso", "enso-auto"],
    });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: true,
    });

    expect(result).toMatchObject({
      allowed: false,
      code: "model_not_in_plan",
      model: "hanzo/zen6",
    });
  });

  it("runs the plan's own model when the agent's default is outside it and none was named", async () => {
    mockBalance(0);
    mockSubscription(false);
    vi.spyOn(client, "getTier").mockResolvedValue({
      name: "free",
      allowedModels: ["enso", "enso-auto"],
    });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: false,
    });

    expect(result).toMatchObject({ allowed: true, model: "enso" });
  });

  it("refuses a paid plan whose balance is spent", async () => {
    mockBalance(0);
    mockSubscription(false);
    vi.spyOn(client, "getTier").mockResolvedValue({ name: "pro", allowedModels: ["*"] });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
      named: true,
    });

    expect(result).toMatchObject({ allowed: false, code: "payment_required" });
  });

  it("allows a model the plan names, with or without the provider prefix", async () => {
    mockBalance(500);
    vi.spyOn(client, "getTier").mockResolvedValue({ name: "pro", allowedModels: ["zen6"] });

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
    });

    expect(result.allowed).toBe(true);
  });

  it("an unreadable plan is billing_unavailable, never a paywall", async () => {
    mockBalance(500);
    vi.spyOn(client, "getTier").mockRejectedValue(new Error("network error"));

    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      token: "user-jwt",
      model: "hanzo/zen6",
    });

    expect(result).toMatchObject({ allowed: false, code: "billing_unavailable" });
  });

  it("no IAM config means no billing enforced (self-hosted)", async () => {
    const result = await checkBillingAllowance({ tenant: TENANT });

    expect(result.allowed).toBe(true);
  });

  it("open gate mode allows all (development/testing)", async () => {
    const env = process.env.BILLING_GATE_MODE;
    process.env.BILLING_GATE_MODE = "open";

    try {
      const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });
      expect(result.allowed).toBe(true);
    } finally {
      if (env === undefined) {
        delete process.env.BILLING_GATE_MODE;
      } else {
        process.env.BILLING_GATE_MODE = env;
      }
    }
  });

  it("Commerce API failure fails closed by default (production)", async () => {
    vi.spyOn(client, "getBalance").mockRejectedValue(new Error("network error"));
    vi.spyOn(client, "getSubscriptionStatus").mockRejectedValue(new Error("network error"));

    const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });

    expect(result.allowed).toBe(false);
  });

  it("warn mode allows when Commerce is unreachable (staging)", async () => {
    const env = process.env.BILLING_GATE_MODE;
    process.env.BILLING_GATE_MODE = "warn";

    vi.spyOn(client, "getBalance").mockRejectedValue(new Error("network error"));
    vi.spyOn(client, "getSubscriptionStatus").mockRejectedValue(new Error("network error"));

    try {
      const result = await checkBillingAllowance({ iamConfig: IAM_CONFIG, tenant: TENANT });
      expect(result.allowed).toBe(true);
    } finally {
      if (env === undefined) {
        delete process.env.BILLING_GATE_MODE;
      } else {
        process.env.BILLING_GATE_MODE = env;
      }
    }
  });

  it("dedicated mode uses node budget independently of global billing", async () => {
    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      nodeBillingMode: "dedicated",
      nodeBudgetCents: 1000,
      nodeSpentCents: 500,
    });

    expect(result.allowed).toBe(true);
  });

  it("dedicated mode blocks when node budget is exhausted", async () => {
    const result = await checkBillingAllowance({
      iamConfig: IAM_CONFIG,
      tenant: TENANT,
      nodeBillingMode: "dedicated",
      nodeBudgetCents: 500,
      nodeSpentCents: 600,
    });

    expect(result.allowed).toBe(false);
  });
});
