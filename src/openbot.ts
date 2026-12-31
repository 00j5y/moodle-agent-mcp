import { createHmac } from "node:crypto";
import { post, refusal } from "./post.ts";
import { matching, type Service } from "./service.ts";

/** https://github.com/openbot-hub/openbot/blob/main/docs/webhooks.md */
export const openbot: Service = {
  name: "openbot",
  fields: [
    {
      name: "openbotWebhook",
      accept: matching(
        /^https:\/\/hooks\.openbot\.run\/v1\/webhooks\/[\w-]{1,200}$/,
      ),
    },
    {
      name: "openbotSecret",
      accept: matching(/^whsec_[A-Za-z0-9+/_-]{20,200}={0,2}$/),
    },
  ],
  pauseMs: 1000,

  async send({ openbotWebhook = "", openbotSecret = "" }, message, signal) {
    const { id, title, items, notes } = message;
    const body = JSON.stringify({
      type: "moodle.reminders",
      data: { title, reminders: items, notes },
    });
    const timestamp = `${Math.floor(Date.now() / 1000)}`;
    const signature = createHmac("sha256", openbotSecret)
      .update(`${timestamp}.${id}.${body}`)
      .digest("hex");
    const { pathname } = new URL(openbotWebhook);
    const reply = await post("openbot", pathname, body, signal, {
      "x-openbot-timestamp": timestamp,
      // The same for another try: OpenBot does not start twice for it.
      "x-openbot-delivery-id": id,
      "x-openbot-signature": `sha256=${signature}`,
    });
    if (reply.isOk) return;
    const isGone = [401, 403, 404].includes(reply.status);
    throw refusal(
      "openbot",
      reply,
      isGone ? "destinationRefused" : "messageRefused",
    );
  },
};
