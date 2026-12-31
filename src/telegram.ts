import * as z from "zod";
import { post, refusal } from "./post.ts";
import type { ProblemCode } from "./problem.ts";
import { asText, type Message } from "./reminder-message.ts";
import { matching, type Service } from "./service.ts";

const MAX_LENGTH = 4096;
/** Titles never hold it: they have no invisible character. */
const MARK = "\0";

const answer = z.object({ ok: z.boolean(), description: z.string().catch("") });

/** https://core.telegram.org/bots/api#sendmessage */
export const telegram: Service = {
  name: "telegram",
  fields: [
    { name: "telegramToken", accept: matching(/^\d{1,20}:[\w-]{20,100}$/) },
    {
      name: "telegramChat",
      isShown: true,
      accept: matching(/^-?[1-9]\d{0,19}$/),
    },
  ],
  // In a group, no more than 20 a minute.
  pauseMs: 3000,
  fits: (message) => written(message).text.length <= MAX_LENGTH,

  async send({ telegramToken, telegramChat }, message, signal) {
    const body = {
      chat_id: telegramChat,
      ...written(message),
      link_preview_options: { is_disabled: true },
    };
    const reply = await post(
      "telegram",
      `/bot${telegramToken}/sendMessage`,
      JSON.stringify(body),
      signal,
    );
    const { data } = answer.safeParse(reply.json);
    if (reply.isOk && data?.ok) return;
    throw refusal("telegram", reply, reasonOf(reply.status, data?.description));
  },
};

function reasonOf(status: number, description = ""): ProblemCode {
  if (status < 300) return "serviceFailed";
  if (status === 401 || status === 404) return "destinationRefused";
  // The user stopped the bot, never wrote to it, or the group has a new id.
  if (status === 403 || /chat|peer|user/i.test(description)) {
    return "recipientRefused";
  }
  return "messageRefused";
}

/** Nothing is a link, a mention or a command inside code. */
function written(message: Message) {
  const pieces = asText(message, (name) => MARK + name + MARK).split(MARK);
  const entities = [];
  let text = "";
  for (const [index, piece] of pieces.entries()) {
    if (index % 2 === 1) {
      const { length } = piece;
      entities.push({ type: "code", offset: text.length, length });
    }
    text += piece;
  }
  return { text, entities };
}
