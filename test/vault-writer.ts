import { Vault } from "../src/vault.ts";

/** Adds cookies to a vault, one change at a time, until done or killed. */
const [, , file = "", keyFile = "", name = "", turns = ""] = process.argv;

const vault = new Vault(file, keyFile);
await vault.prepare("file");
for (let turn = 0; turn < Number(turns); turn += 1) {
  await vault.update((secrets) => {
    const health = { attemptedAt: 0, okAt: null, problem: null };
    secrets.session ??= { site: "", cookies: [], signedInAt: 0, health };
    secrets.session.cookies.push({ name, value: `${turn}`.repeat(50) });
  });
  if (turn === 0) console.log("writing");
}
