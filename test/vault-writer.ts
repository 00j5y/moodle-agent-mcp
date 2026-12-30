import { Vault } from "../src/vault.ts";
import { Turns } from "./writers.ts";

/** Adds cookies to a vault, one change at a time, until done or killed. */
const [, , file = "", keyFile = "", count = "", name = ""] = process.argv;

const vault = new Vault(file, keyFile);
await vault.prepare("file");
const turns = new Turns();
for (let turn = 0; turn < Number(count); turn += 1) {
  turns.asks();
  await vault.update((secrets) => {
    turns.enters();
    turns.writes();
    const health = { attemptedAt: 0, okAt: null, problem: null };
    secrets.session ??= { site: "", cookies: [], signedInAt: 0, health };
    secrets.session.cookies.push({ name, value: `${turn}`.repeat(50) });
  });
  await turns.leaves();
}
