import { post, refusal } from "./post.ts";
import { asText, type Message } from "./reminder-message.ts";
import type { Service } from "./service.ts";

// Older addresses, and those of the test versions of Discord, still work.
const WEBHOOK =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com(\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+)$/;
const MAX_LENGTH = 2000;
const NO_PREVIEW = 1 << 2;

/** https://docs.discord.com/developers/resources/webhook */
export const discord: Service = {
  name: "discord",
  fields: [
    {
      name: "discordWebhook",
      accept: (text) => {
        const [, path] = WEBHOOK.exec(text) ?? [];
        return path ? `https://discord.com${path}` : null;
      },
    },
  ],
  pauseMs: 1000,
  fits: (message) => written(message).length <= MAX_LENGTH,

  async send({ discordWebhook = "" }, message, signal) {
    const body = {
      content: written(message),
      allowed_mentions: { parse: [] },
      flags: NO_PREVIEW,
    };
    const { pathname } = new URL(discordWebhook);
    const reply = await post(
      "discord",
      `${pathname}?wait=true`,
      JSON.stringify(body),
      signal,
    );
    if (reply.isOk) return;
    const isGone = [401, 403, 404].includes(reply.status);
    throw refusal(
      "discord",
      reply,
      isGone ? "destinationRefused" : "messageRefused",
    );
  },
};

/** Nothing is a link, a mention or a format inside these marks. */
function written(message: Message): string {
  return asText(message, (name) => `\`${name.replaceAll("`", "'")}\``);
}
