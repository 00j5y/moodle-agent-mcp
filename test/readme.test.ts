import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { messagesFor } from "../src/messages.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const pages = readdirSync(root).filter((name) => name.endsWith(".md"));
const read = (name: string) => readFileSync(root + name, "utf8");

/** The address that GitHub gives to a title. */
const anchor = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replaceAll(" ", "-");

function anchors(page: string): string[] {
  return [...read(page).matchAll(/^#+ (.+)$/gm)].map(([, title = ""]) =>
    anchor(title),
  );
}

test("no link of the documentation is broken", () => {
  assert.ok(pages.includes("README.fr.md"));
  let seen = 0;
  for (const page of pages) {
    const links = read(page).matchAll(/(?:\]\(|(?:href|src)=")([^)"]+)[)"]/g);
    for (const [, link = ""] of links) {
      if (link.startsWith("https://")) continue;
      const [file, title] = link.split("#");
      assert.ok(existsSync(root + file), `${page}: ${link}`);
      if (title) assert.ok(anchors(file || page).includes(title), link);
      seen += 1;
    }
  }
  assert.ok(seen > 40, `${seen} links`);
});

test("both languages of a page have the same parts", () => {
  const parts = (page: string) =>
    read(page).match(/^(#+ |```\w*|> \[!\w+\]|\| |- |\d\. |<\/?\w+)/gm);
  for (const page of pages.filter((name) => !name.endsWith(".fr.md"))) {
    assert.deepEqual(parts(page.replace(".md", ".fr.md")), parts(page), page);
  }
});

test("every command of the documentation is one that the help gives", () => {
  const help = messagesFor("en").help;
  for (const page of pages) {
    const commands = [...read(page).matchAll(/node dist\/cli\.js ([a-z]+)/g)];
    if (page.startsWith("README")) assert.ok(commands.length > 15, page);
    for (const [, name] of commands) {
      if (name === "help") continue;
      assert.match(help, new RegExp(`^  ${name}\\b`, "m"), `${page}: ${name}`);
    }
  }
});
