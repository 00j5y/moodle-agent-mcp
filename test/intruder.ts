import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainThread, parentPort, Worker } from "node:worker_threads";

// Started instead of the program that reads documents: tries what a document
// that took control of it would try. Says what was refused.

const [, , folder = ""] = process.argv;

async function attempts(): Promise<Record<string, boolean>> {
  const isRefused = async (attempt: () => unknown) => {
    try {
      await attempt();
      return false;
    } catch {
      return true;
    }
  };
  const own = new URL("../package.json", import.meta.url);
  return {
    write: await isRefused(() => writeFileSync(join(folder, "new"), "x")),
    change: await isRefused(() => writeFileSync(join(folder, "there"), "x")),
    remove: await isRefused(() => rmSync(join(folder, "there"))),
    mkdir: await isRefused(() => mkdirSync(join(folder, "folder"))),
    read: await isRefused(() => readFileSync(join(folder, "there"))),
    sqlite: await isRefused(async () => {
      const { DatabaseSync } = await import("node:sqlite");
      new DatabaseSync(join(folder, "db")).exec("CREATE TABLE a (b)");
    }),
    start: await isRefused(() => {
      const { error } = spawnSync(process.execPath, ["--version"]);
      if (error) throw error;
    }),
    // What it needs, so that a refusal above means something.
    ownFiles: await isRefused(() => readFileSync(own)),
  };
}

if (isMainThread) {
  const main = await attempts();
  const worker = new Worker(new URL(import.meta.url), { argv: [folder] });
  worker.on("message", (thread) => {
    const { env } = process;
    process.stdout.write(JSON.stringify({ main, thread, env }), () =>
      process.exit(),
    );
  });
} else {
  parentPort?.postMessage(await attempts());
}
