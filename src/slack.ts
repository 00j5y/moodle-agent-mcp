import { post, refusal } from "./post.ts";
import { asBlocks } from "./reminder-message.ts";
import { matching, type Service } from "./service.ts";

const GONE =
  /^(invalid_token|no_active_hooks|no_service|no_team|team_disabled|channel_is_archived|channel_not_found|user_not_found|action_prohibited|posting_to_general_channel_denied)/;

/** https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks */
export const slack: Service = {
  name: "slack",
  fields: [
    {
      name: "slackWebhook",
      accept: matching(
        /^https:\/\/hooks\.slack\.com\/services\/\w+\/\w+\/\w+$/,
      ),
    },
  ],
  pauseMs: 1000,

  async send({ slackWebhook = "" }, message, signal) {
    const body = {
      // For the notification only: the blocks are what is shown.
      text: escaped(message.title),
      blocks: asBlocks(message).map((text) => ({
        type: "section",
        text: { type: "plain_text", text: escaped(text), emoji: false },
      })),
    };
    const { pathname } = new URL(slackWebhook);
    const reply = await post("slack", pathname, JSON.stringify(body), signal);
    if (reply.isOk && reply.text.trim() === "ok") return;
    const isGone =
      [401, 403, 404, 410].includes(reply.status) || GONE.test(reply.text);
    const refused = isGone ? "destinationRefused" : "messageRefused";
    throw refusal("slack", reply, reply.isOk ? "serviceFailed" : refused);
  },
};

function escaped(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
