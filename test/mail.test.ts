import assert from "node:assert/strict";
import os from "node:os";
import { afterEach, mock, test } from "node:test";
import tls from "node:tls";
import { type Destination, destinationsFor } from "../src/destinations.ts";
import { sendInTime } from "../src/engine.ts";
import { messagesFor } from "../src/messages.ts";
import { Problem, type ProblemCode } from "../src/problem.ts";
import type { Message } from "../src/reminder-message.ts";
import { explain } from "../src/status.ts";
import { FakeMail, type MailTrouble, type Step } from "./fake-mail.ts";
import { leaked } from "./leaks.ts";

const PASSWORD = "mot de passe-très-secret";
const ACCESS = {
  mailServer: "",
  mailFrom: "camille@example.org",
  mailUser: "",
  mailPassword: PASSWORD,
  mailTo: "",
};
const MESSAGE: Message = {
  id: "ab".repeat(32),
  title: "1 rappel Moodle à lire",
  items: [
    {
      title: "TP1",
      course: "Réseaux",
      about: "Dans 2 jours",
      when: "mercredi 12 mai 2027 à 14:00",
      before: "",
      doubt: "",
    },
  ],
  notes: [],
};

let server: FakeMail;

afterEach(async () => {
  mock.restoreAll();
  await server.close();
});

/** `isSafe`: as on port 465, which only the system can listen on. */
async function start({ isSafe = false, isTrusted = true, host = "" } = {}) {
  server = await FakeMail.start(isSafe, host || "localhost");
  server.login = { user: ACCESS.mailFrom, password: PASSWORD };
  const { connect } = tls;
  const mocked = (options: tls.ConnectionOptions, done?: () => void) => {
    assert.notEqual(options.rejectUnauthorized, false);
    return connect(
      {
        ...options,
        ...(options.port === 465 && { port: server.port }),
        ...(isTrusted && { ca: server.certificate.cert }),
      },
      done,
    );
  };
  mock.method(tls, "connect", mocked as typeof connect);
  return isSafe ? "localhost:465" : `localhost:${server.port}`;
}

async function send(
  mailServer: string,
  options: Partial<
    typeof ACCESS & { message: Message; timeoutMs: number }
  > = {},
): Promise<void> {
  const { message = MESSAGE, timeoutMs = 10_000, ...values } = options;
  const mail = { ...ACCESS, mailServer, ...values };
  const [destination] = destinationsFor(["mail"], {
    read: async () => ({ destinations: { mail } }),
  });
  await sendInTime(destination as Destination, message, timeoutMs);
}

async function problemOf(...given: Parameters<typeof send>): Promise<Problem> {
  try {
    await send(...given);
  } catch (error) {
    assert.ok(error instanceof Problem, `${error}`);
    for (const language of ["en", "fr"] as const) {
      const told = explain(messagesFor(language), error);
      assert.deepEqual(
        leaked([PASSWORD, ACCESS.mailFrom], told + error.stack),
        [],
      );
    }
    return error;
  }
  throw new Error("the message was accepted");
}

/** The headers, and the text once decoded. */
function read(written: string | undefined): {
  headers: string[];
  text: string;
} {
  const [head = "", ...body] = (written ?? "").split("\r\n\r\n");
  return {
    headers: head.split("\r\n"),
    text: Buffer.from(body.join(""), "base64").toString(),
  };
}

for (const isSafe of [false, true]) {
  const way = isSafe ? "encrypted from the start" : "encrypted by STARTTLS";
  test(`a reminder is sent by mail, ${way}`, async () => {
    // Only a name with a dot would be sent.
    mock.method(os, "hostname", () => "camille.example.org");
    await send(await start({ isSafe }));
    const { headers, text } = read(server.messages[0]);
    assert.equal(server.messages.length, 1);
    assert.equal(
      text,
      "1 rappel Moodle à lire\n\n“TP1” · “Réseaux”\nDans 2 jours · mercredi 12 mai 2027 à 14:00",
    );
    const [date = ""] = headers.splice(3, 1);
    assert.ok(Math.abs(Date.parse(date.slice(6)) - Date.now()) < 60_000, date);
    const subject = Buffer.from(MESSAGE.title).toString("base64");
    assert.deepEqual(headers, [
      `From: <${ACCESS.mailFrom}>`,
      `To: <${ACCESS.mailFrom}>`,
      `Subject: =?UTF-8?B?${subject}?=`,
      `Message-ID: <${MESSAGE.id}@example.org>`,
      "Auto-Submitted: auto-generated",
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
    ]);
    const clear = server.lines.filter((told) => !told.isSafe);
    assert.deepEqual(
      clear.map(({ line }) => line),
      isSafe ? [] : ["EHLO [127.0.0.1]", "STARTTLS"],
    );
    const told = server.lines.map(({ line }) => line).join("\n");
    assert.ok(
      !told.includes("camille.example.org"),
      "the name of this computer left",
    );
  });
}

test("mail can use another login, and go to another address", async () => {
  const address = await start();
  server.login.user = "camille";
  await send(address, { mailUser: "camille", mailTo: "autre@example.net" });
  const lines = server.lines.map(({ line }) => line);
  assert.ok(lines.includes(`MAIL FROM:<${ACCESS.mailFrom}>`));
  assert.ok(lines.includes("RCPT TO:<autre@example.net>"));
  const { headers } = read(server.messages[0]);
  assert.ok(headers.includes("To: <autre@example.net>"));
});

/** Whether the password, or the reminder, was told to the server. */
function said(): { password: boolean; reminder: boolean } {
  return {
    password: server.lines.some(({ line }) => line.startsWith("AUTH")),
    reminder: server.lines.some(({ line }) => line === "DATA"),
  };
}

test("without encryption, neither the password nor the reminder leaves", async () => {
  const nothing = { password: false, reminder: false };
  const cases: [string, Parameters<typeof start>[0], MailTrouble?][] = [
    ["not offered", {}, "502 Not here"],
    ["refused", {}, "454 Not now"],
    ["a certificate nobody vouches for", { isTrusted: false }],
    ["the same, from the start", { isTrusted: false, isSafe: true }],
    ["the certificate of another server", { host: "other.example.org" }],
  ];
  for (const [name, options, trouble] of cases) {
    const address = await start(options);
    if (trouble) server.troubles.STARTTLS = trouble;
    server.offersTls = name !== "not offered";
    const { code } = await problemOf(address);
    assert.equal(code, "mailNotEncrypted", name);
    assert.deepEqual(said(), nothing, name);
    mock.restoreAll();
    await server.close();
  }
});

test("each refusal of a mail server says what to do", async () => {
  const quoted = `for ${ACCESS.mailFrom} with ${PASSWORD}`;
  const cases: [Step, string, ProblemCode, string][] = [
    ["AUTH", "535 5.7.8 Wrong password", "destinationRefused", "mail 535"],
    ["AUTH", "534 5.7.9 App password", "destinationRefused", "mail 534"],
    ["AUTH", "454 4.7.0 Later", "serviceFailed", "mail 454"],
    ["AUTH", "421 4.7.0 Too many logins", "serviceFailed", "mail 421"],
    ["connect", "421 4.7.0 Too many", "serviceFailed", "mail 421"],
    ["connect", "554 No", "serviceFailed", "mail 554"],
    ["MAIL", "452 4.5.3 Too many", "serviceFailed", "mail 452"],
    ["MAIL", "553 Not your address", "messageRefused", "mail 553"],
    ["RCPT", "450 4.2.1 Too many", "serviceFailed", "mail 450"],
    ["RCPT", "550 5.1.1 Nobody", "recipientRefused", "mail 550"],
    ["DATA", "554 No", "messageRefused", "mail 554"],
    ["end", "550 5.7.1 Spam", "messageRefused", "mail 550"],
    ["end", "451 4.7.1 Later", "serviceFailed", "mail 451"],
  ];
  const address = await start();
  for (const [step, answer, code, detail] of cases) {
    server.troubles[step] = `${answer} ${quoted}`;
    const problem = await problemOf(address);
    assert.deepEqual(
      [problem.code, problem.detail],
      [code, detail],
      `${step}: ${answer}`,
    );
    delete server.troubles[step];
  }
  assert.deepEqual(server.messages, []);
  // A wrong password, as the server finds out.
  const { code } = await problemOf(address, { mailPassword: "un autre" });
  assert.equal(code, "destinationRefused");
  await send(address);
  assert.equal(server.messages.length, 1);
});

test("a mail server that is slow or cuts does not hold anything", async () => {
  const address = await start();
  const steps = ["connect", "EHLO", "STARTTLS", "AUTH", "MAIL", "RCPT", "DATA"];
  for (const step of [...steps, "end"] as Step[]) {
    server.troubles[step] = { cuts: true };
    const cut = await problemOf(address);
    assert.equal(cut.code, "serviceUnreachable", `cut at ${step}`);
    server.troubles[step] = { hangs: true };
    const before = Date.now();
    const slow = await problemOf(address, { timeoutMs: 300 });
    assert.deepEqual([slow.code, slow.detail], ["sendTimeout", "mail"], step);
    assert.ok(Date.now() - before < 2000, `slow at ${step}`);
    for (const [language, text] of [
      ["en", /^The mail server took .*Internet.* port .*destination add mail$/],
      ["fr", /^Le serveur de mail a .*Internet.* port .*destination add mail$/],
    ] as const) {
      assert.match(explain(messagesFor(language, String), slow), text);
    }
    delete server.troubles[step];
    // Nothing goes on behind the back of the user.
    for (let i = 0; server.open > 0 && i < 100; i++) {
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.equal(server.open, 0, `still connected after ${step}`);
  }
  const { port } = server;
  await server.close();
  const { code, detail } = await problemOf(`localhost:${port}`);
  assert.deepEqual([code, detail], ["serviceUnreachable", "mail ECONNREFUSED"]);
  await start();
});

test("a title from Moodle cannot add a header, an address or a command", async () => {
  const address = await start();
  const hostile = [
    "TP\r\nBcc: tous@example.org",
    "TP\n\n<b>corps</b>",
    "TP\r\n.\r\nMAIL FROM:<x@example.org>",
    "=?UTF-8?B?QmNj?=",
  ];
  const [item] = MESSAGE.items;
  assert.ok(item);
  await send(address, {
    message: {
      ...MESSAGE,
      items: hostile.map((title) => ({ ...item, title, course: title })),
    },
  });
  const { headers, text } = read(server.messages[0]);
  assert.equal(server.messages.length, 1);
  assert.deepEqual(
    headers.map((header) => header.split(":")[0]),
    [
      "From",
      "To",
      "Subject",
      "Date",
      "Message-ID",
      "Auto-Submitted",
      "MIME-Version",
      "Content-Type",
      "Content-Transfer-Encoding",
    ],
  );
  assert.ok(headers.every((header) => /^[\x20-\x7e]{1,998}$/.test(header)));
  assert.ok(text.includes("tous@example.org"));
  const commands = server.lines.map(({ line }) => line.split(" ")[0]);
  assert.deepEqual(commands.slice(-3), ["MAIL", "RCPT", "DATA"]);
  assert.equal(commands.filter((verb) => verb === "MAIL").length, 1);
});
