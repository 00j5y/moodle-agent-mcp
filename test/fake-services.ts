import { createHmac, randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { text } from "node:stream/consumers";
import type { ServiceName } from "../src/reminder-settings.ts";
import type { Values } from "../src/service.ts";
import { sendToFakes } from "./to-fake-services.ts";

export type Posted = Exclude<ServiceName, "mail">;

export const HOSTS = {
  discord: "discord.com",
  slack: "hooks.slack.com",
  telegram: "api.telegram.org",
  whatsapp: "graph.facebook.com",
  openbot: "hooks.openbot.run",
} satisfies Record<Posted, string>;

export interface Answer {
  status: number;
  body?: string | object;
  headers?: OutgoingHttpHeaders;
}

/** What to do instead of the usual answer. */
export type Trouble = Answer | "hangs" | "cuts" | "cuts midway";

export interface Received {
  at: number;
  method: string;
  host: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  /** What it was answered. 0 when it was not. */
  status: number;
  /** Whether the other end gave up before the answer. */
  gaveUp: boolean;
}

const secret = (bytes = 24) => randomBytes(bytes).toString("hex");

/** What the user would have copied from each service. Made up each time. */
export const ACCESS = {
  discord: {
    discordWebhook: `https://discord.com/api/webhooks/112233/${secret()}`,
  },
  slack: {
    slackWebhook: `https://hooks.slack.com/services/T0EXAMPLE/B0EXAMPLE/${secret()}`,
  },
  telegram: { telegramToken: `445566:${secret()}`, telegramChat: "778899001" },
  whatsapp: {
    whatsappToken: `EAA${secret()}`,
    whatsappSender: "100200300400",
    whatsappRecipient: "33639980000",
    whatsappTemplate: "moodle_reminder",
    whatsappLanguage: "en",
  },
  openbot: {
    openbotWebhook: `https://hooks.openbot.run/v1/webhooks/${secret(16)}`,
    openbotSecret: `whsec_${secret()}`,
  },
} satisfies Record<Posted, Values>;

/** All of it: even a chat or a phone number is private. */
export const SECRETS = Object.values(ACCESS)
  .flatMap((values): string[] => Object.values(values))
  .filter((value) => value.length >= 8 && value !== "moodle_reminder")
  .flatMap((value) => [value, value.split("/").at(-1) ?? value]);

export function bodyOf(received: Received | undefined) {
  return JSON.parse(received?.body ?? "null");
}

/** The services, as their documentation says they answer. */
export class FakeServices {
  readonly received: Received[] = [];
  readonly origin: string;
  /** For the commands that a test starts. */
  readonly env: NodeJS.ProcessEnv;
  readonly #troubles = new Map<Posted, Trouble[]>();
  readonly #disliked = new Map<Posted, string>();
  readonly #close: () => Promise<void>;

  static async start(): Promise<FakeServices> {
    const server = createServer((req, res) => {
      fakes.#answer(req, res).catch(() => res.destroy());
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${port}`;
    const restore = sendToFakes(origin);
    const fakes = new FakeServices(origin, async () => {
      restore();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    });
    return fakes;
  }

  private constructor(origin: string, close: () => Promise<void>) {
    this.origin = origin;
    this.#close = close;
    const preload = new URL("./to-fake-services.ts", import.meta.url);
    this.env = { FAKE_SERVICES: origin, NODE_OPTIONS: `--import=${preload}` };
  }

  close(): Promise<void> {
    return this.#close();
  }

  /** What the next messages to this service meet, one after the other. */
  trouble(service: Posted, ...troubles: Trouble[]): void {
    this.#troubles.set(service, troubles);
  }

  /** From now on, it refuses each message in which this is written. */
  dislike(service: Posted, text: string): void {
    this.#disliked.set(service, text);
  }

  /** What came since the last time. */
  take(): Received[] {
    return this.received.splice(0);
  }

  async #answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const [, host = "", path = ""] =
      /^\/([^/]+)(\/.*)$/.exec(req.url ?? "") ?? [];
    const { method = "", headers } = req;
    const at = Date.now();
    const body = await text(req);
    const received: Received = {
      at,
      method,
      host,
      path,
      headers,
      body,
      status: 0,
      gaveUp: false,
    };
    const send = (answer: Answer) => {
      received.status = answer.status;
      reply(res, answer);
    };
    this.received.push(received);
    const service = (Object.keys(SERVICES) as Posted[]).find(
      (name) => SERVICES[name].host === host,
    );
    if (!service) return send({ status: 418 });
    const disliked = this.#disliked.get(service);
    if (disliked && body.includes(disliked)) {
      return send({ status: 400, body: { message: "Blocked", code: 20 } });
    }
    const trouble =
      this.#troubles.get(service)?.shift() ??
      SERVICES[service].answer(received);
    if (trouble === "cuts") return void res.destroy();
    if (trouble === "hangs") {
      res.on("close", () => {
        received.gaveUp = true;
      });
    } else if (trouble === "cuts midway") {
      res.writeHead(200, { "content-length": 100 });
      res.write("{", () => res.destroy());
    } else {
      send(trouble);
    }
  }
}

function reply(
  res: ServerResponse,
  { status, body = "", headers = {} }: Answer,
): void {
  const isText = typeof body === "string";
  res.writeHead(status, {
    "content-type": isText ? "text/plain" : "application/json",
    ...headers,
  });
  res.end(isText ? body : JSON.stringify(body));
}

const SERVICES: Record<
  Posted,
  { host: string; answer(received: Received): Answer }
> = {
  discord: {
    host: HOSTS.discord,
    answer({ path, body }) {
      const { pathname } = new URL(ACCESS.discord.discordWebhook);
      if (path !== `${pathname}?wait=true`) {
        const message = "Unknown Webhook";
        return { status: 404, body: { message, code: 10015 } };
      }
      const { content } = JSON.parse(body);
      return typeof content === "string" && content.length <= 2000
        ? { status: 200, body: { id: "1" } }
        : { status: 400, body: { content: ["Must be 2000 or fewer."] } };
    },
  },
  slack: {
    host: HOSTS.slack,
    answer({ path, body }) {
      if (path !== new URL(ACCESS.slack.slackWebhook).pathname) {
        return { status: 403, body: "invalid_token" };
      }
      const { blocks } = JSON.parse(body) as {
        blocks: { text: { type: string; text: string } }[];
      };
      const isRight =
        blocks.length <= 50 &&
        blocks.every(({ text }) => text.text && text.text.length <= 3000);
      return isRight
        ? { status: 200, body: "ok" }
        : { status: 400, body: "invalid_blocks" };
    },
  },
  telegram: {
    host: HOSTS.telegram,
    answer({ path, body }) {
      const fails = (status: number, description: string) => ({
        status,
        body: { ok: false, error_code: status, description },
      });
      if (path !== `/bot${ACCESS.telegram.telegramToken}/sendMessage`) {
        return fails(401, "Unauthorized");
      }
      const { chat_id, text } = JSON.parse(body);
      if (chat_id !== ACCESS.telegram.telegramChat) {
        return fails(400, "Bad Request: chat not found");
      }
      if (text.length > 4096) {
        return fails(400, "Bad Request: message is too long");
      }
      return { status: 200, body: { ok: true, result: {} } };
    },
  },
  whatsapp: {
    host: HOSTS.whatsapp,
    answer({ path, headers, body }) {
      const { whatsappToken, whatsappSender, whatsappTemplate } =
        ACCESS.whatsapp;
      const fails = (status: number, code: number) => ({
        status,
        body: { error: { message: `(#${code})`, code, fbtrace_id: "A" } },
      });
      if (headers.authorization !== `Bearer ${whatsappToken}`) {
        return fails(401, 190);
      }
      if (path !== `/v27.0/${whatsappSender}/messages`) return fails(400, 33);
      const { template } = JSON.parse(body);
      if (template.name !== whatsappTemplate) return fails(404, 132001);
      const [{ parameters }] = template.components;
      const [{ text }] = parameters;
      if (parameters.length !== 1) return fails(400, 132000);
      if (text.length > 1000) return fails(400, 132005);
      if (/[\n\t]| {4}/.test(text)) return fails(400, 132018);
      return { status: 200, body: { messages: [{ id: "wamid.1" }] } };
    },
  },
  openbot: {
    host: HOSTS.openbot,
    answer({ path, headers, body }) {
      const { openbotWebhook, openbotSecret } = ACCESS.openbot;
      if (path !== new URL(openbotWebhook).pathname) return { status: 404 };
      const id = headers["x-openbot-delivery-id"];
      const timestamp = headers["x-openbot-timestamp"];
      const signature = createHmac("sha256", openbotSecret)
        .update(`${timestamp}.${id}.${body}`)
        .digest("hex");
      const isLate = Math.abs(Date.now() / 1000 - Number(timestamp)) > 300;
      const isSigned = headers["x-openbot-signature"] === `sha256=${signature}`;
      if (isLate || !isSigned) return { status: 401 };
      const isEvent = typeof JSON.parse(body).type === "string";
      return { status: isEvent ? 202 : 400 };
    },
  },
};
