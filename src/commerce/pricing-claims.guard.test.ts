import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Prices are Commerce's. This repo states none of its own: a hanzo.bot plan
// price written anywhere here must be the one cloud's `GET /v1/billing/plans`
// answers, and any other monthly price must name the vendor it belongs to.
//
// The table is Commerce's catalogue as hanzoai/bot#75 records it. When Commerce
// changes a price, this table and every claim the guard finds change together.
const COMMERCE_PLANS: ReadonlyArray<{ name: string; usdPerMonth: number }> = [
  { name: "Go", usdPerMonth: 8 },
  { name: "Pro", usdPerMonth: 15 }, // the entry resident bot
  { name: "Dev", usdPerMonth: 45 },
  { name: "Max", usdPerMonth: 95 },
  { name: "Ultra", usdPerMonth: 195 },
];

// Monthly prices that are some other vendor's, listed with the file that quotes
// them. Nothing in these files is read as a Hanzo plan claim.
const THIRD_PARTY: ReadonlyArray<{ file: RegExp; vendor: string }> = [
  { file: /^docs\/(zh-CN\/)?install\/gcp\.md$/, vendor: "Google Cloud VM sizes" },
  { file: /^docs\/(zh-CN\/)?platforms\/digitalocean\.md$/, vendor: "DigitalOcean / Oracle Cloud" },
  { file: /^docs\/(zh-CN\/)?platforms\/raspberry-pi\.md$/, vendor: "DigitalOcean droplet" },
  { file: /^docs\/(zh-CN\/)?vps\.md$/, vendor: "Oracle Cloud Always Free" },
  { file: /^docs\/providers\/claude-max-api-proxy\.md$/, vendor: "Anthropic Claude Max" },
  { file: /^src\/agents\/opencode-zen-models\.ts$/, vendor: "OpenCode Black" },
  { file: /^src\/agents\/bot-tools\.venture-studio\.test\.ts$/, vendor: "test fixture" },
];

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ROOTS = ["README.md", "CLAUDE.md", "AGENTS.md", "LLM.md", "VISION.md", "BOUNDARY.md"];
const DIRS = ["docs", "skills", "src", "extensions", "apps", "packages"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".turbo",
  "coverage",
  "build",
  ".build",
  "assets",
]);
const TEXT = /\.(md|mdx|ts|tsx|mts|js|mjs|json|ya?ml|html|swift|kt|xml|strings)$/;
const SELF = "src/commerce/pricing-claims.guard.test.ts";

// "$15/mo", "$15 / month", "$15 per month", "$15 a month", "$15/mes", "$15/月".
const MONTHLY_PRICE =
  /\$\s?(\d[\d,]*(?:\.\d{1,2})?)\s?(?:\/|per\s|a\s)\s?(?:mo\b|month|mes\b|mês|月)/gi;
const PLAN_WORD = new RegExp(`\\b(${COMMERCE_PLANS.map((p) => p.name).join("|")})\\b`, "g");
// A paused sandbox meters nothing. A line that puts "paused" next to metering
// words has to say so.
const PAUSED = /\bpaused\b/i;
const METERING = /\b(meter(s|ed|ing)?|bill(s|ed|ing)?|charg(e|es|ed|ing)|costs?)\b/i;
const NOTHING = /\b(nothing|not|never|no|free|zero)\b|\$0\b/i;

/** Why a line misstates Commerce, or null when it does not. */
function misstatement(line: string): string | null {
  for (const m of line.matchAll(MONTHLY_PRICE)) {
    const usd = Number(m[1].replaceAll(",", ""));
    const plans = [...new Set([...line.matchAll(PLAN_WORD)].map((p) => p[1]))];
    if (plans.length !== 1) {
      return `${m[0]} names no single Commerce plan (${COMMERCE_PLANS.map((p) => p.name).join("/")}); name the plan, or list the vendor in THIRD_PARTY`;
    }
    const plan = COMMERCE_PLANS.find((p) => p.name === plans[0])!;
    if (usd !== plan.usdPerMonth) {
      return `${plan.name} is $${plan.usdPerMonth}/mo in Commerce, not ${m[0]}`;
    }
  }
  if (PAUSED.test(line) && METERING.test(line) && !NOTHING.test(line)) {
    return "a paused sandbox meters nothing";
  }
  return null;
}

function listText(dir: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(path.join(repoRoot, dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) {
        listText(rel, out);
      }
    } else if (entry.isFile() && TEXT.test(entry.name)) {
      out.push(rel);
    }
  }
}

describe("hanzo.bot pricing claims", () => {
  it("rejects a wrong plan price, an unnamed price and a metered pause", () => {
    expect(misstatement("Pro — $12/mo, one resident bot")).toMatch(/Pro is \$15\/mo/);
    expect(misstatement("| Ultra | $199 per month |")).toMatch(/Ultra is \$195\/mo/);
    expect(misstatement("Bots start at $9/month")).toMatch(/names no single Commerce plan/);
    expect(misstatement("Go $8/mo or Pro $15/mo")).toMatch(/names no single Commerce plan/);
    expect(misstatement("A paused sandbox is still billed hourly.")).toBe(
      "a paused sandbox meters nothing",
    );
  });

  it("accepts every Commerce plan at its own price", () => {
    for (const plan of COMMERCE_PLANS) {
      expect(misstatement(`**${plan.name}** — $${plan.usdPerMonth}/mo`)).toBeNull();
    }
    expect(misstatement("A paused sandbox meters nothing.")).toBeNull();
  });

  it("finds no claim in the repo that disagrees with Commerce", () => {
    const files = ROOTS.filter((f) => {
      try {
        readFileSync(path.join(repoRoot, f));
        return true;
      } catch {
        return false;
      }
    });
    for (const dir of DIRS) {
      listText(dir, files);
    }
    expect(files.length).toBeGreaterThan(1000);

    const offenders: string[] = [];
    for (const file of files) {
      if (file === SELF || THIRD_PARTY.some((t) => t.file.test(file))) {
        continue;
      }
      const lines = readFileSync(path.join(repoRoot, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        const why = misstatement(line);
        if (why) {
          offenders.push(`${file}:${i + 1}: ${why}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it("lists only third-party files that still quote a monthly price", () => {
    const files: string[] = [];
    for (const dir of ["docs", "src"]) {
      listText(dir, files);
    }
    const quoting = files.filter((f) =>
      new RegExp(MONTHLY_PRICE.source, "i").test(readFileSync(path.join(repoRoot, f), "utf8")),
    );
    const stale = THIRD_PARTY.filter(({ file }) => !quoting.some((f) => file.test(f)));
    expect(stale.map((t) => t.vendor)).toEqual([]);
  });
});
