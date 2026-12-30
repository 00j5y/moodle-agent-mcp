import SMTPConnection from "nodemailer/lib/smtp-connection";
import { isUnproven } from "./http.ts";
import { Problem } from "./problem.ts";
import { asText, type Message } from "./reminder-message.ts";
import { matching, type Service } from "./service.ts";

/** Encrypted from the start. On any other port, encryption comes first. */
const TLS_PORT = "465";
const ADDRESS =
  /^(?=.{3,254}$)[\w.!#$%&'*+/=?^`{|}~-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

const orEmpty = (accept: (text: string) => string | null) => (text: string) =>
  text === "" ? "" : accept(text);

export const mail: Service = {
  name: "mail",
  fields: [
    { name: "mailServer", isShown: true, accept: acceptServer },
    { name: "mailFrom", isShown: true, accept: matching(ADDRESS) },
    {
      name: "mailUser",
      isShown: true,
      accept: orEmpty(matching(/^[^\p{C}]{1,300}$/u)),
    },
    { name: "mailPassword", accept: matching(/^[^\p{C}]{1,1000}$/u) },
    { name: "mailTo", isShown: true, accept: orEmpty(matching(ADDRESS)) },
  ],
  pauseMs: 1000,

  async send(values, message, signal) {
    const { mailServer = "", mailFrom = "", mailPassword = "" } = values;
    const [host = "", port = TLS_PORT] = mailServer.split(":");
    const connection = new SMTPConnection({
      host,
      port: Number(port),
      secure: port === TLS_PORT,
      requireTLS: true,
      tls: { minVersion: "TLSv1.2" },
      // Otherwise, the server is given the name of this computer.
      name: "[127.0.0.1]",
    });
    const to = values.mailTo || mailFrom;
    const login = { user: values.mailUser || mailFrom, pass: mailPassword };
    try {
      await new Promise<void>((resolve, reject) => {
        const then = (next: () => void) => (error?: Error | null) =>
          error ? reject(error) : next();
        signal.addEventListener("abort", () =>
          reject(new Problem("sendTimeout", "mail")),
        );
        connection.on("error", reject);
        connection.connect(
          then(() =>
            connection.login(
              login,
              then(() =>
                connection.send(
                  { from: mailFrom, to },
                  written(message, mailFrom, to),
                  then(resolve),
                ),
              ),
            ),
          ),
        );
      });
    } catch (error) {
      throw error instanceof Problem ? error : problemFrom(error);
    } finally {
      connection.close();
    }
  },
};

function acceptServer(text: string): string | null {
  const [, host = "", port = TLS_PORT] =
    /^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::(\d{1,5}))?$/i.exec(text) ??
    [];
  return host && Number(port) > 0 && Number(port) < 65_536
    ? `${host.toLowerCase()}:${Number(port)}`
    : null;
}

/** Nothing from Moodle is in the headers, and the rest is encoded. */
function written(message: Message, from: string, to: string): string {
  const domain = from.slice(from.lastIndexOf("@"));
  return [
    `From: <${from}>`,
    `To: <${to}>`,
    `Subject: =?UTF-8?B?${encoded(message.title)}?=`,
    `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
    // The same for another try, so that a mailbox can tell.
    `Message-ID: <${message.id}${domain}>`,
    "Auto-Submitted: auto-generated",
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    ...(encoded(asText(message)).match(/.{1,76}/g) ?? []),
    "",
  ].join("\r\n");
}

function encoded(text: string): string {
  return Buffer.from(text).toString("base64");
}

/** Only codes: what the server says can quote the address or the password. */
function problemFrom(error: unknown): Problem {
  const { code, originalCode, responseCode, command } = error as Partial<
    Record<string, unknown>
  >;
  const status = Number(responseCode) || 0;
  const reason = `${originalCode ?? code}`;
  const known = /^[A-Z0-9_]+$/.test(reason) ? reason : "";
  const detail = `mail ${status || known}`.trim();
  if (code === "ETLS" || isUnproven(known)) {
    return new Problem("mailNotEncrypted", detail);
  }
  if (status >= 400 && status < 500)
    return new Problem("serviceFailed", detail);
  if (code === "EAUTH") return new Problem("destinationRefused", detail);
  if (status === 0) return new Problem("serviceUnreachable", detail);
  if (command === "RCPT TO") return new Problem("recipientRefused", detail);
  return command === "MAIL FROM" || command === "DATA"
    ? new Problem("messageRefused", detail)
    : new Problem("serviceFailed", detail);
}
