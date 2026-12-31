import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import * as z from "zod";
import { type KeyPlace, keyFile, systemKeychain } from "./keychain.ts";
import {
  atomically,
  fileProblem,
  isBeyondUse,
  openDatabase,
  removeDatabase,
  whileLocked,
} from "./private-file.ts";
import { Problem } from "./problem.ts";
import { isSessionCookie } from "./session.ts";

const CIPHER = "aes-256-gcm";
const KEY = /^[0-9a-f]{64}$/;

const TABLES = `
CREATE TABLE vault (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key_place TEXT NOT NULL,
  key_id TEXT NOT NULL,
  nonce BLOB NOT NULL,
  tag BLOB NOT NULL,
  data BLOB NOT NULL
) STRICT;
`;
const SCHEMA = { version: 1, tables: TABLES, waitMs: 5000 };

const bytes = z.instanceof(Uint8Array);
const vaultRow = z.object({
  key_place: z.enum(["keychain", "file"]),
  key_id: z.string(),
  nonce: bytes,
  tag: bytes.refine(({ length }) => length === 16),
  data: bytes,
});
type VaultRow = z.infer<typeof vaultRow>;
export type KeyPlaceName = VaultRow["key_place"];

/** What the last checks of a connection said. Instants in milliseconds. */
const health = z.object({
  attemptedAt: z.number(),
  okAt: z.number().nullable(),
  problem: z.object({ code: z.string(), detail: z.string() }).nullable(),
});
export type Health = z.infer<typeof health>;

const cookie = z.object({ name: z.string(), value: z.string() });
export type Cookie = z.infer<typeof cookie>;

const session = z.object({
  site: z.string(),
  // Older versions kept more: gone as soon as the vault is read.
  cookies: z
    .array(cookie)
    .transform((all) => all.filter(({ name }) => isSessionCookie(name))),
  signedInAt: z.number(),
  health,
  /** Seconds without a visit after which the site ends it; 0 if not told. */
  timeout: z.number().optional(),
  /** The destinations that were told that the site ended it. */
  cutTold: z.array(z.string()).optional(),
  /** When a program set out to tell a destination, until it has. */
  cutClaims: z.record(z.string(), z.number()).optional(),
});
export type Session = z.infer<typeof session>;

const moodleKey = z.object({ site: z.string(), token: z.string(), health });
export type MoodleKey = z.infer<typeof moodleKey>;

const secrets = z.object({
  calendar: z.string().optional(),
  session: session.optional(),
  key: moodleKey.optional(),
  // By service, then by field.
  destinations: z
    .record(z.string(), z.record(z.string(), z.string()))
    .optional(),
});
export type Secrets = z.infer<typeof secrets>;

/**
 * The calendar link, the session, the Moodle key and what gives access to the
 * destinations of reminders, encrypted in one file.
 * The key that opens it is kept elsewhere, in the keychain of the system. The
 * encryption also proves that nobody changed the file.
 */
export class Vault {
  readonly path: string;
  readonly #keyFile: string;
  readonly #keychain: (account: string) => KeyPlace;
  /** Keys read, or being read, so that the keychain is asked only once. */
  readonly #keys = new Map<string, Promise<Buffer>>();

  constructor(
    path: string,
    keyFilePath: string,
    keychain: (account: string) => KeyPlace = systemKeychain,
  ) {
    this.path = path;
    this.#keyFile = keyFilePath;
    this.#keychain = keychain;
  }

  async read(): Promise<Secrets> {
    if (!existsSync(this.path)) return {};
    return this.#use(async (db) => {
      const opened = await this.#open(db);
      return opened ? this.#decrypt(opened.row, opened.key) : {};
    });
  }

  /** What the next command will find: the key may have gone since. */
  readAgain(): Promise<Secrets> {
    this.#keys.clear();
    return this.read();
  }

  /** Null when there is no vault. */
  async keyPlace(): Promise<KeyPlaceName | null> {
    if (!existsSync(this.path)) return null;
    return this.#use(async (db) => this.#row(db)?.key_place ?? null);
  }

  /**
   * Changes what is in the vault, with what other agents put there since.
   * False when there is no vault.
   */
  async update(change: (secrets: Secrets) => void): Promise<boolean> {
    if (!existsSync(this.path)) return false;
    return this.#use(async (db) => {
      for (;;) {
        // The keychain may ask the user: nobody else must wait for that.
        const opened = await this.#open(db);
        if (!opened) return false;
        const { key } = opened;
        const done = atomically(db, () => {
          const row = this.#row(db);
          if (row?.key_id !== opened.row.key_id) return false;
          const content = this.#decrypt(row, key);
          change(content);
          this.#save(db, content, key, row.key_place);
          return true;
        });
        if (done) return true;
      }
    });
  }

  /**
   * Makes sure that secrets can be kept, before asking the user for one. True
   * if the vault is new. Never takes another place for the key by itself.
   */
  async prepare(place?: KeyPlaceName): Promise<boolean> {
    const check = (row: VaultRow, key: Buffer) => {
      this.#decrypt(row, key);
      if (place && place !== row.key_place) throw new Problem("keyPlace");
      return false;
    };
    return this.#use(async (db) => {
      // The keychain may ask the user: no agent must wait for that.
      const known = await this.#open(db);
      if (known) return check(known.row, known.key);
      return whileLocked(db, async () => {
        const row = this.#row(db);
        if (row) return check(row, await this.#keyOf(row));
        const chosen = place ?? "keychain";
        const key = randomBytes(32);
        const keeper = this.#place(chosen);
        const text = key.toString("hex");
        await keeper.write(text);
        let found: string | null = null;
        try {
          found = await keeper.read();
          if (found !== text) throw new Problem("keychainRefused");
        } catch (error) {
          // Nothing will say later that this key is there. A whole one that is
          // not this one belongs to somebody else.
          if (!KEY.test(found ?? "")) {
            await keeper.erase().catch(() => {
              throw new Problem(
                "keyLeft",
                chosen === "file" ? this.#keyFile : "",
              );
            });
          }
          throw error;
        }
        this.#save(db, {}, key, chosen);
        this.#keys.set(idOf(key), Promise.resolve(key));
        return true;
      });
    });
  }

  /** Undoes `prepare`, unless something was put in the vault meanwhile. */
  async discardIfEmpty(): Promise<void> {
    await this.#use((db) =>
      whileLocked(db, async () => {
        const row = this.#row(db);
        if (!row) return;
        const content = this.#decrypt(row, await this.#keyOf(row));
        if (Object.keys(content).length > 0) return;
        await this.#place(row.key_place).erase();
        db.exec("DELETE FROM vault");
      }),
    );
  }

  /**
   * Erases the vault and its key, even when they cannot be read. Returns what
   * kept the key from being erased: alone, it opens nothing.
   */
  async erase(): Promise<Problem | null> {
    this.#keys.clear();
    if (!existsSync(this.path)) {
      await keyFile(this.#keyFile).erase();
      return null;
    }
    // The key goes while nobody can create another vault with a new one.
    const eraseKeys = async (places: KeyPlaceName[]) => {
      let refused: Problem | null = null;
      for (const place of places) {
        await this.#place(place)
          .erase()
          .catch((error) => {
            refused =
              error instanceof Problem ? error : new Problem("unexpected");
          });
      }
      return refused;
    };
    try {
      return await this.#use((db) =>
        whileLocked(db, async () => {
          const used = db.prepare("SELECT key_place FROM vault").get();
          db.exec("DELETE FROM vault");
          if (!used) return null;
          return eraseKeys(
            used.key_place === "file" ? ["file"] : ["keychain", "file"],
          );
        }),
      );
    } catch (error) {
      if (!isBeyondUse(error)) throw error;
      const refused = await eraseKeys(["keychain", "file"]);
      removeDatabase(this.path);
      return refused;
    }
  }

  async #use<T>(use: (db: DatabaseSync) => Promise<T>): Promise<T> {
    let db: DatabaseSync | undefined;
    try {
      db = openDatabase(this.path, SCHEMA);
      return await use(db);
    } catch (error) {
      const problem = fileProblem(error, this.path);
      const isDamaged =
        problem instanceof Problem && problem.code === "storeUnreadable";
      // Moving this file away would leave its key: `signout` erases both.
      throw isDamaged ? new Problem("vaultDamaged", this.path) : problem;
    } finally {
      db?.close();
    }
  }

  #row(db: DatabaseSync): VaultRow | null {
    const row = db.prepare("SELECT * FROM vault").get();
    if (!row) return null;
    const { success, data } = vaultRow.safeParse(row);
    if (!success) throw new Problem("vaultDamaged", this.path);
    return data;
  }

  #place(name: KeyPlaceName): KeyPlace {
    if (name === "file") return keyFile(this.#keyFile);
    // One entry per data folder: found again even if the vault is damaged.
    const folder = realpathSync(dirname(this.path));
    const account = createHash("sha256").update(folder).digest("hex");
    return this.#keychain(`vault-${account.slice(0, 16)}`);
  }

  /** Null when the vault is empty. */
  async #open(
    db: DatabaseSync,
  ): Promise<{ row: VaultRow; key: Buffer } | null> {
    for (;;) {
      const row = this.#row(db);
      if (!row) return null;
      try {
        return { row, key: await this.#keyOf(row) };
      } catch (error) {
        // Another program may be erasing the vault, its key first: once it is
        // done, there is no vault, or a new one.
        const now = atomically(db, () => this.#row(db));
        if (now?.key_id === row.key_id) throw error;
      }
    }
  }

  #keyOf(row: VaultRow): Promise<Buffer> {
    const { key_id } = row;
    const known = this.#keys.get(key_id);
    if (known) return known;
    const reading = this.#readKey(row);
    this.#keys.set(key_id, reading);
    // The next one asks again: the user may have unlocked the keychain.
    reading.catch(() => this.#keys.delete(key_id));
    return reading;
  }

  async #readKey({ key_id, key_place }: VaultRow): Promise<Buffer> {
    const text = await this.#place(key_place).read();
    const key = Buffer.from(text && KEY.test(text) ? text : "", "hex");
    if (idOf(key) !== key_id) throw new Problem("vaultKeyMissing", this.path);
    return key;
  }

  #decrypt(row: VaultRow, key: Buffer): Secrets {
    try {
      const cipher = createDecipheriv(CIPHER, key, row.nonce);
      cipher.setAuthTag(row.tag);
      const text = Buffer.concat([cipher.update(row.data), cipher.final()]);
      return secrets.parse(JSON.parse(text.toString()));
    } catch {
      throw new Problem("vaultDamaged", this.path);
    }
  }

  #save(
    db: DatabaseSync,
    content: Secrets,
    key: Buffer,
    place: KeyPlaceName,
  ): void {
    const id = idOf(key);
    const nonce = randomBytes(12);
    const cipher = createCipheriv(CIPHER, key, nonce);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(content)),
      cipher.final(),
    ]);
    db.prepare(
      `INSERT OR REPLACE INTO vault (id, key_place, key_id, nonce, tag, data)
        VALUES (1, ?, ?, ?, ?, ?)`,
    ).run(place, id, nonce, cipher.getAuthTag(), data);
  }
}

/** Tells keys apart, without helping to find them. */
function idOf(key: Buffer): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
