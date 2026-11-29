import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Prices live in Commerce, and only there. hanzo.bot's plans, what they cost and
// what is metered are what cloud's `GET /v1/billing/plans` answers. This repo
// states none of them; a page that needs a price links to the surface that reads
// Commerce. So the guard keeps no price table: it refuses every price, metering
// amount or metering claim it finds, unless that one line quotes another vendor's
// price and is listed below with the vendor the line names.

type Exemption = {
  file: string;
  /** Text copied from the line, which must contain `vendor`. */
  quote: string;
  /** The third party whose price or metering the line states. */
  vendor: string;
};

const THIRD_PARTY: ReadonlyArray<Exemption> = [
  // Hosting a node yourself: the VM, droplet or board is the vendor's to price.
  { file: "docs/install/fly.md", quote: "~$10-15/month on Fly.io", vendor: "Fly.io" },
  { file: "docs/zh-CN/install/fly.md", quote: "Fly.io 上约 $10-15/月", vendor: "Fly.io" },
  {
    file: "docs/install/gcp.md",
    quote: "a Google Cloud VM costs about $5-12/mo",
    vendor: "Google Cloud",
  },
  {
    file: "docs/install/gcp.md",
    quote: "| e2-medium | 2 vCPU, 4GB RAM          | ~$25/mo",
    vendor: "e2-medium",
  },
  {
    file: "docs/install/gcp.md",
    quote: "| e2-small  | 2 vCPU, 2GB RAM          | ~$12/mo",
    vendor: "e2-small",
  },
  {
    file: "docs/zh-CN/install/gcp.md",
    quote: "Google Cloud VM 大约 $5-12/月",
    vendor: "Google Cloud",
  },
  {
    file: "docs/zh-CN/install/gcp.md",
    quote: "| e2-small | 2 vCPU，2GB RAM         | ~$12/月",
    vendor: "e2-small",
  },
  { file: "docs/install/hetzner.md", quote: "a Hetzner VPS at about $5/month", vendor: "Hetzner" },
  { file: "docs/zh-CN/install/hetzner.md", quote: "约 $5/月的 Hetzner VPS", vendor: "Hetzner" },
  {
    file: "docs/platforms/digitalocean.md",
    quote: "on DigitalOcean for **$6/month** (or $4/mo",
    vendor: "DigitalOcean",
  },
  {
    file: "docs/platforms/digitalocean.md",
    quote: "a $0/month option and don’t mind ARM + provider-specific setup, see the [Oracle Cloud",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/platforms/digitalocean.md",
    quote: "Oracle Cloud: can be $0/month",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/platforms/digitalocean.md",
    quote: "DigitalOcean account ([signup with $200 free credit]",
    vendor: "DigitalOcean",
  },
  { file: "docs/platforms/digitalocean.md", quote: "**$6/mo droplet**", vendor: "droplet" },
  {
    file: "docs/platforms/digitalocean.md",
    quote:
      "Oracle Cloud offers **Always Free** ARM instances that are significantly more powerful than any paid option here — for $0/month.",
    vendor: "Oracle Cloud",
  },
  { file: "docs/platforms/digitalocean.md", quote: "$12/mo droplet", vendor: "droplet" },
  {
    file: "docs/zh-CN/platforms/digitalocean.md",
    quote: "以 **$6/月**（或使用预留定价 $4/月）在 DigitalOcean",
    vendor: "DigitalOcean",
  },
  {
    file: "docs/zh-CN/platforms/digitalocean.md",
    quote: "$0/月的选项且不介意 ARM + 特定提供商的设置，请参阅 [Oracle Cloud",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/zh-CN/platforms/digitalocean.md",
    quote: "Oracle Cloud：可以 $0/月",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/zh-CN/platforms/digitalocean.md",
    quote: "DigitalOcean 账户（[注册可获 $200 免费额度]",
    vendor: "DigitalOcean",
  },
  { file: "docs/zh-CN/platforms/digitalocean.md", quote: "**$6/mo droplet**", vendor: "droplet" },
  { file: "docs/zh-CN/platforms/digitalocean.md", quote: "$12/mo droplet", vendor: "droplet" },
  {
    file: "docs/platforms/raspberry-pi.md",
    quote: "on a Raspberry Pi for **~$35-80** one-time cost",
    vendor: "Raspberry Pi",
  },
  {
    file: "docs/platforms/raspberry-pi.md",
    quote: "| **Pi 4 (2GB)** | ~$45          | $0           | + power (~$5/yr)",
    vendor: "Pi 4",
  },
  {
    file: "docs/platforms/raspberry-pi.md",
    quote: "| DigitalOcean   | $0            | $6/mo        | $72/year",
    vendor: "DigitalOcean",
  },
  {
    file: "docs/platforms/raspberry-pi.md",
    quote: "| Hetzner        | $0            | €3.79/mo     | ~$50/year",
    vendor: "Hetzner",
  },
  {
    file: "docs/zh-CN/platforms/raspberry-pi.md",
    quote: "在 Raspberry Pi 上运行持久、常驻的 HanzoBot Gateway 网关，**一次性成本约 $35-80**",
    vendor: "Raspberry Pi",
  },
  {
    file: "docs/zh-CN/platforms/raspberry-pi.md",
    quote: "| **Pi 4 (2GB)** | ~$45       | $0       | + 电费（约 $5/年）",
    vendor: "Pi 4",
  },
  {
    file: "docs/zh-CN/platforms/raspberry-pi.md",
    quote: "| DigitalOcean   | $0         | $6/月    | $72/年",
    vendor: "DigitalOcean",
  },
  {
    file: "docs/zh-CN/platforms/raspberry-pi.md",
    quote: "| Hetzner        | $0         | €3.79/月 | 约 $50/年",
    vendor: "Hetzner",
  },
  {
    file: "docs/vps.md",
    quote: "**Oracle Cloud (Always Free)**: [Oracle](/platforms/oracle) — $0/month",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/zh-CN/vps.md",
    quote: "**Oracle Cloud（永久免费）**：[Oracle](/platforms/oracle) — $0/月",
    vendor: "Oracle Cloud",
  },
  {
    file: "docs/gateway/local-models.md",
    quote: "Mac Studios or equivalent GPU rig (~$30k+)",
    vendor: "Mac Studio",
  },
  {
    file: "docs/zh-CN/gateway/local-models.md",
    quote: "Mac Studio 或同等 GPU 配置（约 $30k+）",
    vendor: "Mac Studio",
  },
  // Model providers' own prices and billing.
  {
    file: "docs/providers/claude-max-api-proxy.md",
    quote: "| Anthropic API           | Pay per token (~$15/M input, $75/M output for Opus)",
    vendor: "Anthropic",
  },
  {
    file: "docs/providers/claude-max-api-proxy.md",
    quote: "| Claude Max subscription | $200/month flat",
    vendor: "Claude Max",
  },
  {
    file: "docs/zh-CN/providers/claude-max-api-proxy.md",
    quote: "| Anthropic API   | 按 token 计费（Opus 约 $15/M 输入，$75/M 输出）",
    vendor: "Anthropic",
  },
  {
    file: "docs/reference/token-use.md",
    quote: "cache writes are billed at a higher multiplier. See Anthropic’s",
    vendor: "Anthropic",
  },
  {
    file: "src/agents/opencode-zen-models.ts",
    quote: "OpenCode Black ($20/$100/$200/month subscriptions)",
    vendor: "OpenCode Black",
  },
  {
    file: "src/gateway/marketplace/billing.test.ts",
    quote: "// Sonnet 4: $3/$15 per MTok",
    vendor: "Sonnet",
  },
  {
    file: "src/gateway/marketplace/billing.test.ts",
    quote: "// Sonnet input: 1M tokens * $3/MTok",
    vendor: "Sonnet",
  },
  {
    file: "src/gateway/marketplace/billing.test.ts",
    quote: "// Sonnet output: 100K tokens * $15/MTok",
    vendor: "Sonnet",
  },
  {
    file: "src/gateway/marketplace/billing.test.ts",
    quote: "// Opus: $15/$75 per MTok",
    vendor: "Opus",
  },
  {
    file: "src/gateway/marketplace/billing.test.ts",
    quote: "// Fallback: $3/$15 per MTok (same as sonnet)",
    vendor: "sonnet",
  },
  {
    file: "src/gateway/marketplace.e2e.test.ts",
    quote: "// Sonnet list price: $3/MTok input + $15/MTok output",
    vendor: "Sonnet",
  },
  {
    file: "src/gateway/marketplace.e2e.test.ts",
    quote: "// Fallback (Sonnet list price): $3/$15 per MTok",
    vendor: "Sonnet",
  },
  {
    file: "src/infra/provider-usage.fetch.codex.test.ts",
    quote: 'toBe("Plus ($12.50)")',
    vendor: "Plus",
  },
  // Made-up values in tests and examples, named as such on the line.
  {
    file: "src/agents/bot-tools.venture-studio.test.ts",
    quote: 'willingnessToPay: "$299/month"',
    vendor: "willingnessToPay",
  },
  {
    file: "src/gateway/billing/iam-billing-client.test.ts",
    quote: 'plan: { id: "plan-example", name: "Example", price: 100',
    vendor: "Example",
  },
  {
    file: "skills/hanzo-commerce/SKILL.md",
    quote: '"name": "Example product", "price": 25.00',
    vendor: "Example product",
  },
];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SELF = "src/commerce/pricing-claims.guard.test.ts";
// Everything in the checkout is read, at any depth and of any extension, except:
const SKIP_DIRS: Record<string, string> = {
  ".git": "version-control internals",
  node_modules: "installed dependencies, not this repo's text",
  dist: "build output, regenerated from the sources scanned here",
  coverage: "test-run output, never committed",
  ".claude": "local agent state and worktrees, never committed",
};
const SKIP_FILES: Record<string, string> = {
  [SELF]: "it plants the claims it refuses, to prove it refuses them",
  "extensions/diffs/assets/viewer-runtime.js":
    "a vendored, minified 9 MB bundle of syntax grammars",
};
// A file with a NUL in its first 8 KiB is binary (images, fonts, archives).

function normalize(line: string): string {
  return line
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&#36;|&#x24;|&dollar;/gi, "$")
    .replace(/&#8364;|&euro;/gi, "€")
    .replace(/&#163;|&pound;/gi, "£")
    .replaceAll("＄", "$");
}

const AMOUNT =
  /(?:\b(?:US|USD|C|CA|A|AU|NZ|HK|S)\$|(?<![\w\\$])[$€£])\s?\d[\d,]*(?:\.\d+)?k?|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|dollars?|euros?)\b|\b(?:USD|EUR|GBP)\s?\d[\d,]*(?:\.\d+)?/gi;
// What makes an amount a price: a unit within a few words after it...
const UNIT_AFTER =
  /^[^.;\n]{0,30}?(?:(?:\/\s?|\b(?:per|a|an|every|each)\s+)(?:mo|mth|month|yr|year|annum|user|seat|bot|query|page|request|call|token|m?tok|m\b|hour|hr|day|week|credit|mes|mês|月|年)|\b(?:monthly|annual(?:ly)?|yearly|weekly|daily|hourly)\b)/i;
// ...or billing words on the same line.
const BILLING_CONTEXT =
  /\b(?:hanzo\w*|plans?|tiers?|subscriptions?|credits?|starter|billing|billed|pricing)\b/i;
// A price as code: a PRICE/CENTS/COST constant or a `price` field.
const PRICE_CODE =
  /\b[A-Z][A-Z0-9_]*(?:PRICE|CENTS|COST)[A-Z0-9_]*\s*[:=]\s*\d|["']?\bprice["']?\s*:\s*\d/;
// What is metered: "billed per query", "usage is tracked ...".
const METERING_CLAIM =
  /\b(?:billed|metered|charged)\s+(?:per|at|by)\b|\busage\s+is\s+(?:tracked|metered|recorded|billed)\b/i;
// A paused sandbox meters nothing, and a line that says "paused" beside
// metering words has to say exactly that.
const PAUSED = /\b(?:paused|pausing|suspended)\b/i;
const METER_WORD = /\b(?:meter(?:s|ed|ing)?|bill(?:s|ed|ing)?|charg(?:e|es|ed|ing)|costs?)\b/i;
const METERS_NOTHING =
  /\b(?:meters?|bills?|charges?|costs?)\s+nothing\b|\b(?:is|are)\s+(?:not|never)\s+(?:metered|billed|charged)\b(?!\s+for\b)/i;
// "not billed for compute, only for disk" is billing with a qualifier.
const QUALIFIED = /\b(?:only|but|except|still|however)\b/i;

/** Why one line states a price, metering amount or metering claim; null when it states none. */
function claim(raw: string, shell: boolean): string | null {
  const line = normalize(raw);
  for (const m of line.matchAll(AMOUNT)) {
    const amount = m[0];
    const before = line.slice(0, m.index);
    const after = line.slice(m.index + amount.length);
    // A currency prefix (`US$`, `C$`) is written in capitals; `s$4` is a JS identifier.
    if (/^[A-Za-z]+\$/.test(amount) && !/^[A-Z]+\$/.test(amount)) {
      continue;
    }
    // `$0`..`$9` are positional parameters in a shell and awk, and closure
    // arguments in Swift (`\($0)`, `{ $0.x }`); they are not money.
    if (
      /^\$\d$/.test(amount) &&
      (shell || /(?:print\s|[{"'\\])$/.test(before) || /^(?:[}"')]|\.[A-Za-z])/.test(after))
    ) {
      continue;
    }
    if (UNIT_AFTER.test(after) || BILLING_CONTEXT.test(line)) {
      return `states the price ${amount.trim()}`;
    }
  }
  if (PRICE_CODE.test(line)) {
    return "states a price in code";
  }
  if (METERING_CLAIM.test(line)) {
    return "states how usage is metered";
  }
  if (
    PAUSED.test(line) &&
    METER_WORD.test(line) &&
    (!METERS_NOTHING.test(line) || QUALIFIED.test(line))
  ) {
    return "a paused sandbox meters nothing";
  }
  return null;
}

function listFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!(entry.name in SKIP_DIRS)) {
        listFiles(rel, out);
      }
    } else if (entry.isFile() && !(rel in SKIP_FILES)) {
      out.push(rel);
    }
  }
}

function readText(file: string): string | null {
  const buf = readFileSync(path.join(repoRoot, file));
  return buf.subarray(0, 8192).includes(0) ? null : buf.toString("utf8");
}

function isShell(file: string, text: string): boolean {
  return /\.(?:sh|bash|zsh)$/.test(file) || text.startsWith("#!");
}

/** Every line of one file that states a price or metering claim no exemption covers. */
function offendersIn(file: string, text: string): string[] {
  const shell = isShell(file, text);
  const out: string[] = [];
  text.split("\n").forEach((line, i) => {
    const why = claim(line, shell);
    if (why && !THIRD_PARTY.some((e) => e.file === file && line.includes(e.quote))) {
      out.push(`${file}:${i + 1}: ${why}`);
    }
  });
  return out;
}

describe("hanzo.bot pricing claims", () => {
  it("refuses every price form, including ones a monthly-$ pattern misses", () => {
    const planted = [
      "Pro: $12/mo",
      "Pro $12 per month",
      "Pro is 12 USD/mo",
      "Pro is USD 12/month",
      "Pro is €12/mo",
      "Pro is $12 monthly",
      "Pro is 12 dollars a month",
      "Pro is $12 every month",
      "Pro is $12/mth",
      "Pro is $12/user/mo",
      "Pro is $12/yr",
      "Pro is $144/year",
      "PRO is ＄12/mo",
      "Pro is <b>$12</b>/mo",
      "Pro is $12&nbsp;/mo",
      "Pro is &#36;12/mo",
      "Pro is US$12/mo",
      "Pro is C$12/mo",
      "| Pro | $12 | per month |",
      "Go — $8, one resident bot on the Go plan",
      "PRO_CENTS = 1200",
      '"price": 15.00,',
      "Free tier: $5 starter credit granted at signup (no card required).",
      "Each search query is billed per the Hanzo Search pricing tier.",
      "Usage is tracked automatically through the bot gateway.",
    ];
    for (const line of planted) {
      expect(claim(line, false), line).not.toBeNull();
    }
  });

  it("refuses a paused sandbox that is billed, and accepts one that meters nothing", () => {
    expect(claim("A paused sandbox is not free: it is billed hourly.", false)).toBe(
      "a paused sandbox meters nothing",
    );
    expect(claim("A paused sandbox is still metered.", false)).toBe(
      "a paused sandbox meters nothing",
    );
    expect(claim("A paused sandbox meters nothing.", false)).toBeNull();
    expect(claim("Paused sandboxes are not billed.", false)).toBeNull();
    for (const line of [
      "A paused sandbox is not billed for compute, only for disk.",
      "A suspended sandbox is still billed for storage.",
      "While pausing, the sandbox still costs money.",
    ]) {
      expect(claim(line, false), line).toBe("a paused sandbox meters nothing");
    }
  });

  it("reads shell and Swift positional `$N` as code, not money", () => {
    expect(claim(`ZIP=\${1:?"Usage: $0 HanzoBot-<ver>.zip"}`, true)).toBeNull();
    expect(claim(`awk '{print $1}' /tmp/hanzo-bot.txt`, false)).toBeNull();
    expect(claim(`"Installed hanzo-bot \\($0)."`, false)).toBeNull();
  });

  it("finds no price or metering claim in the repo but listed third-party ones", () => {
    const files: string[] = [];
    listFiles("", files);
    expect(files.length).toBeGreaterThan(5000);

    const offenders: string[] = [];
    for (const file of files) {
      const text = readText(file);
      if (text !== null) {
        offenders.push(...offendersIn(file, text));
      }
    }
    expect(offenders).toEqual([]);
  });

  it("exempts only lines that exist and name their vendor", () => {
    const problems: string[] = [];
    for (const e of THIRD_PARTY) {
      if (!e.quote.toLowerCase().includes(e.vendor.toLowerCase())) {
        problems.push(`${e.file}: "${e.quote}" does not name ${e.vendor}`);
        continue;
      }
      const lines = (readText(e.file) ?? "").split("\n").filter((l) => l.includes(e.quote));
      if (lines.length === 0) {
        problems.push(`${e.file}: "${e.quote}" matches no line`);
      } else if (!claim(lines[0], false)) {
        problems.push(`${e.file}: "${e.quote}" states no price, so it needs no exemption`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("does not exempt a Hanzo price added to a third-party page", () => {
    const vps = readText("docs/vps.md") ?? "";
    expect(offendersIn("docs/vps.md", vps)).toEqual([]);
    const planted = `${vps}\nPro: $12/mo\n`;
    expect(offendersIn("docs/vps.md", planted)).toEqual([
      `docs/vps.md:${planted.split("\n").length - 1}: states the price $12`,
    ]);
  });
});
