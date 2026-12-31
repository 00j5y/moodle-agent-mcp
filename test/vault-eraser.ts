import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

/** Erases a vault as `Vault` does, its key first, but takes its time. */
const [, , file = "", keyFile = ""] = process.argv;

const db = new DatabaseSync(file);
db.exec("BEGIN IMMEDIATE");
rmSync(keyFile);
console.log("The key is erased.");
await sleep(500);
db.exec("DELETE FROM vault; COMMIT");
