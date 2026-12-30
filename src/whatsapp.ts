import * as z from "zod";
import { clean } from "./cleaning.ts";
import { post, type Reply, refusal } from "./post.ts";
import { Problem, type ProblemCode } from "./problem.ts";
import { asBlocks, type Message, quote } from "./reminder-message.ts";
import { matching, type Service } from "./service.ts";

const VERSION = "v27.0";
/** Of the 1024 characters of a message, the template takes some. */
const MAX_LENGTH = 900;
const MAX_NAME = 80;

const answer = z.object({ error: z.object({ code: z.number() }) });

/** https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes */
const REASONS: [ProblemCode, number[]][] = [
  [
    "destinationRefused",
    [
      0, 3, 10, 33, 190, 368, 131005, 131031, 131032, 131037, 131042, 131045,
      133006, 133010, 134011, 134102,
    ],
  ],
  ["destinationBusy", [4, 80007, 130429, 131048, 131056, 131064, 133016]],
  [
    "recipientRefused",
    [130403, 130497, 131021, 131026, 131030, 131049, 131050, 131066],
  ],
  [
    "templateRefused",
    [
      131063, 132000, 132001, 132005, 132007, 132012, 132015, 132016, 132018,
      132068, 132069,
    ],
  ],
  ["serviceFailed", [1, 2, 131000, 131016, 131057, 133004, 134101]],
];

/** https://developers.facebook.com/documentation/business-messaging/whatsapp/reference/whatsapp-business-phone-number/message-api */
export const whatsapp: Service = {
  name: "whatsapp",
  fields: [
    { name: "whatsappToken", accept: matching(/^[\w.|-]{20,2000}$/) },
    {
      name: "whatsappSender",
      isShown: true,
      accept: matching(/^\d{5,30}$/),
    },
    {
      name: "whatsappRecipient",
      isShown: true,
      // With its country code: a number that starts with 0 has none.
      accept: (text) =>
        matching(/^[1-9]\d{6,14}$/)(text.replace(/^\+|[\s().-]/g, "")),
    },
    {
      name: "whatsappTemplate",
      isShown: true,
      accept: matching(/^[a-z0-9_]{1,512}$/),
    },
    {
      name: "whatsappLanguage",
      isShown: true,
      accept: matching(/^[a-z]{2,3}(_[A-Z]{2,3})?$/),
    },
  ],
  // Meta limits what one person gets, without saying how much.
  pauseMs: 6000,
  fits: (message) => written(message).length <= MAX_LENGTH,

  async send(values, message, signal) {
    const text = clean(written(message), MAX_LENGTH);
    const body = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: values.whatsappRecipient,
      type: "template",
      template: {
        name: values.whatsappTemplate,
        language: { code: values.whatsappLanguage },
        components: [{ type: "body", parameters: [{ type: "text", text }] }],
      },
    };
    const reply = await post(
      "whatsapp",
      `/${VERSION}/${values.whatsappSender}/messages`,
      JSON.stringify(body),
      signal,
      { authorization: `Bearer ${values.whatsappToken}` },
    );
    if (!reply.isOk) throw refused(reply);
  },
};

/** Meta asks to look at its own codes, not at the status. */
function refused(reply: Reply): Problem {
  const { data } = answer.safeParse(reply.json);
  const code = data?.error.code ?? -1;
  // From 200 to 299, all of them are about missing rights.
  const known =
    code >= 200 && code < 300
      ? "destinationRefused"
      : REASONS.find(([, codes]) => codes.includes(code))?.[0];
  return known
    ? new Problem(known, `whatsapp ${code}`, reply.waitMs)
    : refusal(
        "whatsapp",
        reply,
        reply.status === 401 ? "destinationRefused" : "messageRefused",
      );
}

/** What fills a template must hold on one line. */
function written(message: Message): string {
  return asBlocks(message, (name) => quote(clean(name, MAX_NAME)))
    .map((block) => block.replaceAll("\n", " · "))
    .join(" | ")
    .replace(/\s+/g, " ");
}
