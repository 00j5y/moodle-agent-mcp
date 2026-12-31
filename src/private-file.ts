import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Problem } from "./problem.ts";

const INSIST_EVERY_MS = 250;
const SQLITE_BUSY = 5;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const SQLITE_CANTOPEN = 14;
/** What SQLite opens for one write, at most. */
const SQLITE_NEEDS = 4;

export interface Schema {
  version: number;
  /** Creates the tables. The version is set apart. */
  tables: string;
  /** Brings the content of an older version up to this one. */
  upgrade?: (db: DatabaseSync, from: number) => void;
  /** How long to wait for another process that is writing. */
  waitMs: number;
}

/**
 * Opens an SQLite file that only this user can read. SQLite keeps it whole
 * when a write is cut or two processes meet.
 */
export function openDatabase(path: string, schema: Schema): DatabaseSync {
  const db = createPrivately(path, () => new DatabaseSync(path));
  try {
    // SQLite writes nothing before its first command.
    for (const suffix of SQLITE_FILES) keepPrivate(realpathSync(path) + suffix);
    db.exec(`PRAGMA busy_timeout = ${schema.waitMs}`);
    // What is deleted is overwritten, not only forgotten.
    db.exec("PRAGMA secure_delete = ON");
    if (versionOf(db) !== schema.version) {
      atomically(db, () => {
        const version = versionOf(db);
        if (version > schema.version) throw new Problem("storeTooNew", path);
        if (version === schema.version) return;
        if (version === 0) db.exec(schema.tables);
        else schema.upgrade?.(db, version);
        db.exec(`PRAGMA user_version = ${schema.version}`);
      });
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function versionOf(db: DatabaseSync): number {
  return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}

/** All or nothing, one process at a time. */
export function atomically<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Like `atomically`, when something else must be waited for in between. Never
 * in the server: its other requests would block each other.
 */
export async function whileLocked<T>(
  db: DatabaseSync,
  run: () => Promise<T>,
): Promise<T> {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = await run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** What `create` makes is for this user only, where the system has a say. */
export function createPrivately<T>(path: string, create: () => T): T {
  const umask = process.umask(0o077);
  try {
    mkdirSync(dirname(path), { recursive: true });
    return create();
  } finally {
    process.umask(umask);
  }
}

/** Null when there is no such file. */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw fileProblem(error, path);
  }
}

/** Others read all of it or nothing: it is renamed once complete. */
export function writeWhole(path: string, text: string): void {
  const draft = `${path}.${process.pid}`;
  try {
    createPrivately(draft, () => writeFileSync(draft, text));
    replace(path, draft);
  } catch (error) {
    rmSync(draft, { force: true });
    throw fileProblem(error, path);
  }
}

/** Windows refuses it as long as another program reads the old one. */
function replace(path: string, draft: string): void {
  for (let tries = 1; ; tries += 1) {
    try {
      renameSync(draft, path);
      return;
    } catch (error) {
      const { code = "" } = error as { code?: string };
      const isRead = /^(EPERM|EACCES|EBUSY)$/.test(code);
      if (process.platform !== "win32" || !isRead || tries === 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** What SQLite can put next to its file. The file itself comes first. */
export const SQLITE_FILES = ["", "-journal", "-wal", "-shm"];

/**
 * Takes away the access other users have to a file that was already there, a
 * restored copy for example.
 */
export function keepPrivate(file: string): void {
  // Windows has no such modes: the user's folder protects the file.
  if (process.platform === "win32" || isPrivate(file)) return;
  try {
    chmodSync(file, 0o600);
  } catch {
    // Checked below: some disks refuse, others change nothing in silence.
  }
  if (!isPrivate(file)) throw new Problem("storeNotPrivate", file);
}

/** True for a file that does not exist. */
function isPrivate(file: string): boolean {
  const { mode = 0 } = statSync(file, { throwIfNoEntry: false }) ?? {};
  return (mode & 0o077) === 0;
}

/** Another process kept the file for longer than `waitMs`. */
export function isBusy(error: unknown): boolean {
  if (error instanceof Problem) return error.code === "storeBusy";
  const { errcode = 0 } = error as { errcode?: number };
  return (errcode & 0xff) === SQLITE_BUSY;
}

/**
 * For what must be written in the end: tries again for as long as another
 * process holds the file, or until `signal` says to stop.
 */
export async function insist<T>(
  write: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (;;) {
    try {
      return await write();
    } catch (error) {
      if (!isBusy(error) || signal?.aborted) throw error;
    }
    await sleep(INSIST_EVERY_MS, null, { signal }).catch(() => {});
  }
}

/** Explains what the system or SQLite refused to do with this file. */
export function fileProblem(error: unknown, path: string): unknown {
  if (!(error instanceof Error) || error instanceof Problem) return error;
  const { code, errcode, syscall } = error as {
    code?: string;
    errcode?: number;
    syscall?: string;
  };
  if (code === "ERR_SQLITE_ERROR") {
    const reason = (errcode ?? 0) & 0xff;
    if (isBusy(error)) return new Problem("storeBusy", path);
    if (reason === SQLITE_CANTOPEN && areFilesShort()) {
      return new Problem("tooManyFiles");
    }
    const damaged = [SQLITE_CORRUPT, SQLITE_NOTADB].includes(reason);
    return new Problem(damaged ? "storeUnreadable" : "storeUnavailable", path);
  }
  return syscall ? new Problem("storeUnavailable", path) : error;
}

/** SQLite does not say why it cannot open a file. */
function areFilesShort(): boolean {
  const files: number[] = [];
  try {
    while (files.length < SQLITE_NEEDS) files.push(openSync(devNull, "r"));
    return false;
  } catch {
    return true;
  } finally {
    for (const file of files) closeSync(file);
  }
}

/** Nothing in this file can be erased separately: only the whole of it. */
export function isBeyondUse(error: unknown): boolean {
  return (
    error instanceof Problem &&
    ["storeUnreadable", "vaultDamaged", "storeTooNew"].includes(error.code)
  );
}

export function removeDatabase(path: string): void {
  for (const suffix of SQLITE_FILES) rmSync(path + suffix, { force: true });
}
