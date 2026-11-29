import type { BotConfig, PluginRuntime } from "@hanzo/bot/plugin-sdk/discord";
import { describe, expect, it, vi } from "vitest";
import { discordPlugin } from "./channel.js";
import { setDiscordRuntime } from "./runtime.js";

describe("discordPlugin outbound", () => {
  it("forwards mediaLocalRoots to sendMessageDiscord", async () => {
    const sendMessageDiscord = vi.fn(async () => ({ messageId: "m1" }));
    setDiscordRuntime({
      channel: {
        discord: {
          sendMessageDiscord,
        },
      },
    } as unknown as PluginRuntime);

    const result = await discordPlugin.outbound!.sendMedia!({
      cfg: {} as BotConfig,
      to: "channel:123",
      text: "hi",
      mediaUrl: "/tmp/image.png",
      mediaLocalRoots: ["/tmp/agent-root"],
      accountId: "work",
    });

    expect(sendMessageDiscord).toHaveBeenCalledWith(
      "channel:123",
      "hi",
      expect.objectContaining({
        mediaUrl: "/tmp/image.png",
        mediaLocalRoots: ["/tmp/agent-root"],
      }),
    );
    expect(result).toMatchObject({ channel: "discord", messageId: "m1" });
  });
});

describe("discordPlugin inbound adapter", () => {
  it("normalizes bare channel IDs and user mentions", () => {
    expect(discordPlugin.messaging?.normalizeTarget?.("123456789012345678")).toBe(
      "channel:123456789012345678",
    );
    expect(discordPlugin.messaging?.normalizeTarget?.("<@!123456789012345678>")).toBe(
      "user:123456789012345678",
    );
  });

  it("sends the pairing approval through the Discord runtime", async () => {
    const sendMessageDiscord = vi.fn().mockResolvedValue({ messageId: "approval-1" });
    setDiscordRuntime({
      channel: { discord: { sendMessageDiscord } },
    } as unknown as PluginRuntime);

    await discordPlugin.pairing!.notifyApproval!({ id: "123456789012345678" });

    expect(sendMessageDiscord).toHaveBeenCalledWith("user:123456789012345678", expect.any(String));
  });
});
