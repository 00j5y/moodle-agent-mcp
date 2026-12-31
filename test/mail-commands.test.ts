import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { event, home } from "./destination-home.ts";
import { FakeMail } from "./fake-mail.ts";
import { leaked } from "./leaks.ts";
import { DAY, HOUR } from "./reminders.ts";

test("mail is set up and tried in the same way", async () => {
  const server = await FakeMail.start();
  try {
    const password = "un mot de passe d'application";
    server.login = { user: "camille@example.org", password };
    const authority = join(home.folder, "authority.pem");
    writeFileSync(authority, server.certificate.cert);
    // The two empty answers stand for what is usual.
    const answers = [
      `localhost:${server.port}`,
      "camille@example.org",
      "",
      password,
      "",
    ];
    const added = await home.run(
      ["destination", "add", "mail", "--key-file"],
      `${answers.join("\n")}\n`,
    );
    const env = { NODE_EXTRA_CA_CERTS: authority };
    const tried = await home.run(["destination", "test", "mail"], "", env);
    assert.equal(server.messages.length, 1);
    // Without the authority, nobody vouches for this server.
    const refused = await home.fail(["destination", "test", "mail"]);
    assert.match(refused, /safe connection.*destination add mail/s);
    const written = home.files().map((path) => readFileSync(path, "latin1"));
    const secrets = [password, "camille@example.org"];
    assert.deepEqual(
      leaked(secrets, added + tried + refused + written.join("\n")),
      [],
    );
  } finally {
    await server.close();
  }
});

test("a mail server that refuses the sender loses no reminder", async () => {
  const server = await FakeMail.start();
  try {
    server.login = { user: "camille@example.org", password: "un mot de passe" };
    const authority = join(home.folder, "authority.pem");
    writeFileSync(authority, server.certificate.cert);
    home.env.NODE_EXTRA_CA_CERTS = authority;
    const { user, password } = server.login;
    const answers = [`localhost:${server.port}`, user, "", password, ""];
    const setUp = () =>
      home.run(
        ["destination", "add", "mail", "--key-file"],
        `${answers.join("\n")}\n`,
      );
    await setUp();
    await home.run(["settings", "destinations", "mail"]);
    event("TP1", 2 * DAY - HOUR);
    event("TP2", 2 * DAY - HOUR);

    for (const repair of [
      setUp,
      () => home.run(["destination", "test", "mail"]),
    ]) {
      server.troubles.MAIL = `553 ${user} is not yours`;
      const refused = await home.fail(["remind"]);
      assert.match(refused, /^mail: refused by the service.*“TP1”.*“TP2”/m);
      assert.match(refused, /\(553\).*destination add mail/);
      assert.deepEqual(leaked([user, password], refused), []);
      assert.doesNotMatch(refused, /messages sent/);
      await home.fail(["destination", "test", "mail"]);
      delete server.troubles.MAIL;
      assert.match(await home.run(["remind"]), /^mail: refused/);
      assert.deepEqual(server.messages, []);
      await repair();
      server.messages.length = 0;
      assert.equal(await home.run(["remind"]), "mail: messages sent: 1.\n");
      const [, body = ""] = server.messages.join().split("\r\n\r\n");
      assert.match(Buffer.from(body, "base64").toString(), /“TP1”.*“TP2”/s);
      server.messages.length = 0;
      const db = new DatabaseSync(home.file("calendar.db"));
      db.exec("DELETE FROM told");
      db.close();
    }
  } finally {
    await server.close();
  }
});
