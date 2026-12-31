#!/usr/bin/env node
// Nothing is imported before this check, and nothing newer than what it checks
// is used here: an old Node.js would stop on it, with an error nobody understands.
const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
if (major > 22 || (major === 22 && minor >= 18)) {
  import("./main.ts");
} else {
  console.error(
    `moodle-agent-mcp needs Node.js 22.18 or newer, and this one is ${process.versions.node}. Nothing was written. Install a newer one from https://nodejs.org, then run this again.`,
  );
  console.error(
    `moodle-agent-mcp a besoin de Node.js 22.18 ou plus récent, et celui-ci est le ${process.versions.node}. Rien n'a été écrit. Installez une version plus récente depuis https://nodejs.org, puis relancez.`,
  );
  process.exitCode = 1;
}

export {};
