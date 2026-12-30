import { type AddressInfo, createServer, type Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { type Certificate, certificateFor } from "./certificate.ts";

/** What a mail server is told, step by step. */
export type Step =
  "connect" | "EHLO" | "STARTTLS" | "AUTH" | "MAIL" | "RCPT" | "DATA" | "end";

/** What to do at a step instead of the usual answer. */
export type MailTrouble = string | { hangs: true } | { cuts: true };

const USUAL: Record<Step, string> = {
  connect: "220 mail.example.org ready",
  EHLO: "250-mail.example.org\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 100000",
  STARTTLS: "220 Go ahead",
  AUTH: "235 Welcome",
  MAIL: "250 Sender accepted",
  RCPT: "250 Recipient accepted",
  DATA: "354 Go on",
  end: "250 Queued",
};

/** A mail server (SMTP) on this computer, with a certificate of its own. */
export class FakeMail {
  /** Each line it was told, and whether nobody else could read it. */
  readonly lines: { line: string; isSafe: boolean }[] = [];
  /** The messages it accepted, as they were written. */
  readonly messages: string[] = [];
  readonly troubles: Partial<Record<Step, MailTrouble>> = {};
  /** Whether it offers encryption to those who come without it. */
  offersTls = true;
  login = { user: "", password: "" };
  readonly certificate: Certificate;
  readonly port: number;
  /** How many connections are still open. */
  open = 0;
  readonly #close: () => Promise<void>;

  /** `isSafe`: encrypted from the start, as on port 465. */
  static async start(isSafe = false, host = "localhost"): Promise<FakeMail> {
    const certificate = certificateFor(host);
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      mail.open++;
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        mail.open--;
      });
      mail.#serve(isSafe ? encrypted(socket, certificate) : socket, isSafe);
    });
    // Whichever address "localhost" stands for here.
    await new Promise<void>((done) => server.listen(0, done));
    const { port } = server.address() as AddressInfo;
    const mail = new FakeMail(certificate, port, async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    });
    return mail;
  }

  private constructor(
    certificate: Certificate,
    port: number,
    close: () => Promise<void>,
  ) {
    this.certificate = certificate;
    this.port = port;
    this.#close = close;
  }

  close(): Promise<void> {
    return this.#close();
  }

  #serve(socket: Socket, isSafe: boolean, isBack = false): void {
    socket.on("error", () => {});
    const reply = (step: Step): boolean => {
      const answer = this.troubles[step] ?? USUAL[step];
      if (typeof answer !== "string") {
        if ("cuts" in answer) socket.destroy();
        return false;
      }
      const isOffer = step === "EHLO" && !isSafe && this.offersTls;
      const offer = isOffer ? "250-STARTTLS\r\n" : "";
      socket.write(`${offer}${answer}\r\n`);
      return /^[23]/.test(answer);
    };
    let rest = "";
    let message: string | null = null;
    socket.on("data", (chunk) => {
      rest += chunk;
      if (message !== null) {
        const end = rest.indexOf("\r\n.\r\n");
        if (end < 0) return;
        const accepted = rest.slice(0, end);
        rest = rest.slice(end + 5);
        message = null;
        if (reply("end")) this.messages.push(accepted);
      }
      for (;;) {
        const end = rest.indexOf("\r\n");
        if (end < 0) return;
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        this.lines.push({ line, isSafe });
        const verb = (line.split(" ")[0] ?? "").toUpperCase();
        if (verb === "QUIT") return void socket.end("221 Bye\r\n");
        if (verb === "STARTTLS") {
          socket.removeAllListeners("data");
          if (!reply("STARTTLS")) return;
          this.#serve(encrypted(socket, this.certificate), true, true);
          return;
        }
        if (verb === "AUTH" && !this.troubles.AUTH && !this.#knows(line)) {
          socket.write("535 5.7.8 Wrong password\r\n");
          continue;
        }
        if (!(verb in USUAL)) {
          socket.write("502 What?\r\n");
          continue;
        }
        if (reply(verb as Step) && verb === "DATA") message = "";
      }
    });
    if (!isBack) reply("connect");
  }

  #knows(line: string): boolean {
    const { user, password } = this.login;
    const expected = Buffer.from(`\0${user}\0${password}`).toString("base64");
    return line === `AUTH PLAIN ${expected}`;
  }
}

function encrypted(socket: Socket, certificate: Certificate): TLSSocket {
  return new TLSSocket(socket, { isServer: true, ...certificate });
}
