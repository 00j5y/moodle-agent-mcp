import { existsSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  fileProblem,
  isBusy,
  openDatabase,
  readText,
  removeDatabase,
  writeWhole,
} from "./private-file.ts";
import type { ProblemCode } from "./problem.ts";

/** What was turned on. The program that runs stops as soon as it changes. */
export interface Autostart {
  /** Empty while it is being turned off: nothing starts any more. */
  id: string;
  node: string;
  program: string;
  /** The system starts programs with few variables: they are given again. */
  env: Record<string, string>;
}

/** What the program that runs has to say. */
export interface LastPass {
  id: string;
  endedAt: number;
  problem: { code: ProblemCode; detail: string } | null;
}

const TURN = {
  version: 1,
  tables: "CREATE TABLE turn (unused INTEGER) STRICT",
};
const TURN_WAIT_MS = 5_000;

const switchFile = (file: string) => file.replace(/\.json$/, "-on.db");

const turnFile = (file: string) => file.replace(/\.json$/, ".db");
const passFile = (file: string) => file.replace(/\.json$/, "-last.json");

/** Null when nothing was turned on, or when this cannot be read. */
export function readAutostart(file: string): Autostart | null {
  return parse<Autostart>(readText(file));
}

export function writeAutostart(file: string, autostart: Autostart): void {
  writeWhole(file, JSON.stringify(autostart));
}

export function readLastPass(file: string): LastPass | null {
  return parse<LastPass>(readText(passFile(file)));
}

export function writeLastPass(file: string, pass: LastPass): void {
  writeWhole(passFile(file), JSON.stringify(pass));
}

export function removeAutostart(file: string): void {
  // Left by a command that was killed. One at work keeps its own.
  if (existsSync(switchFile(file))) takeSwitch(file)?.();
  try {
    removeDatabase(turnFile(file));
    for (const path of [passFile(file), file]) rmSync(path, { force: true });
  } catch (error) {
    throw fileProblem(error, file);
  }
}

/**
 * Only one program runs at a time: it holds a file, that the system frees when
 * it ends, whatever the way. Null when another one has it.
 */
export function takeTurn(file: string): DatabaseSync | null {
  return hold(turnFile(file), TURN_WAIT_MS);
}

/**
 * Only one command turns it on at a time: they would stop what the other
 * started. Gives what frees it, or null when another one is at work.
 */
export function takeSwitch(file: string): (() => void) | null {
  const path = switchFile(file);
  const db = hold(path, 0);
  return (
    db &&
    (() => {
      db.close();
      removeDatabase(path);
    })
  );
}

function hold(path: string, waitMs: number): DatabaseSync | null {
  return onTurn(path, waitMs, (db) => {
    db.exec("BEGIN EXCLUSIVE");
    return db;
  });
}

/** Whether a program holds this file now. */
export function isRunning(file: string): boolean {
  const path = turnFile(file);
  if (!existsSync(path)) return false;
  const isFree = onTurn(path, 0, (db) => {
    db.close();
    return true;
  });
  return !isFree;
}

function onTurn<T>(
  path: string,
  waitMs: number,
  use: (db: DatabaseSync) => T,
): T | null {
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(path, { ...TURN, waitMs });
    return use(db);
  } catch (error) {
    db?.close();
    if (isBusy(error)) return null;
    throw fileProblem(error, path);
  }
}

function parse<T>(text: string | null): T | null {
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}
