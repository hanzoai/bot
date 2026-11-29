import fs from "node:fs/promises";
import path from "node:path";
import type { AnyAgentTool } from "../../pi-tools.types.js";
import { assertSandboxPath } from "../../sandbox-paths.js";
import { DEFAULT_MEMORY_ALT_FILENAME, DEFAULT_MEMORY_FILENAME } from "../../workspace.js";

/**
 * Whether a run may reach the workspace's long-term memory (`MEMORY.md`, and
 * the memory tools, whose index includes it).
 *
 * - `full`: no restriction (the default for every run that does not ask).
 * - `local-model-only`: allowed only when the model endpoint this attempt
 *   calls is on this machine (a loopback base URL). Decided per attempt, so a
 *   fallback to a remote provider loses access.
 * - `none`: never.
 *
 * When access is withheld the run keeps exactly one tool, `read`, confined to
 * the workspace and refusing `MEMORY.md` / `memory.md` by file identity (so a
 * symlink or hard link to it is refused too). An allowlist rather than a
 * denylist: exec, grep, session history, memory search and every plugin tool
 * are other ways to the same bytes.
 */
export type LongTermMemoryAccess = "full" | "local-model-only" | "none";

/** The only tool kept when long-term memory is withheld. */
export const MEMORY_WITHHELD_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(["read"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** True when the model's base URL points at this machine. */
export function isLoopbackModelEndpoint(model: { baseUrl?: string }): boolean {
  const baseUrl = model.baseUrl?.trim();
  if (!baseUrl) {
    return false;
  }
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host) || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export function isLongTermMemoryAllowed(
  access: LongTermMemoryAccess | undefined,
  model: { baseUrl?: string },
): boolean {
  if (access === undefined || access === "full") {
    return true;
  }
  if (access === "none") {
    return false;
  }
  return isLoopbackModelEndpoint(model);
}

type FileIdentity = { dev: number; ino: number };

async function statIdentity(filePath: string): Promise<FileIdentity | undefined> {
  try {
    const stat = await fs.stat(filePath);
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return undefined;
  }
}

function readPathArg(args: unknown): string | undefined {
  if (!args || typeof args !== "object") {
    return undefined;
  }
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

/**
 * Wrap `read` so it only opens files inside the workspace and never the
 * long-term memory file, however it is named or linked.
 */
export function wrapReadWithoutLongTermMemory(
  tool: AnyAgentTool,
  workspaceDir: string,
): AnyAgentTool {
  const root = path.resolve(workspaceDir);
  return {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      const filePath = readPathArg(args);
      if (!filePath) {
        throw new Error("read: a path is required");
      }
      const { resolved } = await assertSandboxPath({ filePath, cwd: root, root });
      const target = await statIdentity(resolved);
      if (target) {
        for (const name of [DEFAULT_MEMORY_FILENAME, DEFAULT_MEMORY_ALT_FILENAME]) {
          const memory = await statIdentity(path.join(root, name));
          if (memory && memory.dev === target.dev && memory.ino === target.ino) {
            throw new Error(
              `read: ${name} is long-term memory and is not available to this run (its result leaves this device, or its model is not on this machine)`,
            );
          }
        }
      }
      return tool.execute(toolCallId, args, signal, onUpdate);
    },
  };
}

/** Apply the gate to a run's tool list. */
export function applyLongTermMemoryGate(params: {
  tools: AnyAgentTool[];
  access: LongTermMemoryAccess | undefined;
  model: { baseUrl?: string };
  workspaceDir: string;
}): { tools: AnyAgentTool[]; withheld: boolean } {
  if (isLongTermMemoryAllowed(params.access, params.model)) {
    return { tools: params.tools, withheld: false };
  }
  const tools = params.tools
    .filter((tool) => MEMORY_WITHHELD_TOOL_ALLOWLIST.has(tool.name))
    .map((tool) => wrapReadWithoutLongTermMemory(tool, params.workspaceDir));
  return { tools, withheld: true };
}
