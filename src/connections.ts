import { isDeepStrictEqual } from "node:util";
import { CalendarLink } from "./calendar-link.ts";
import { withoutSecret } from "./cleaning.ts";
import { checkKey } from "./moodle-key.ts";
import { Problem } from "./problem.ts";
import { checkSession, Jar } from "./session.ts";
import type { Settings } from "./settings.ts";
import { MoodleSite } from "./site.ts";
import { isDue } from "./spacing.ts";
import {
  type Cookie,
  type Health,
  type MoodleKey,
  type Secrets,
  type Session,
  Vault,
} from "./vault.ts";

/** Moodle's last word: asking again would not change it. */
const FINAL = ["sessionExpired", "keyRefused"];

/** Shorter ones, such as a language, are no secret but could be a word. */
const MIN_SECRET = 16;
/** Many more than Moodle gives while a page is in memory. */
const MAX_OLD = 100;

/** The calendar link, the session and the Moodle key of the user. */
export class Connections {
  readonly vault: Vault;
  readonly #link: CalendarLink | null;
  /** The cookies used so far: a page can repeat one that is renewed since. */
  #used: string[] = [];

  constructor({
    link,
    vaultFile,
    keyFile,
  }: Pick<Settings, "link" | "vaultFile" | "keyFile">) {
    this.#link = link;
    this.vault = new Vault(vaultFile, keyFile);
  }

  /** The environment comes first: the vault is then not even opened. */
  async calendarLink(): Promise<CalendarLink> {
    if (this.#link) return this.#link;
    const { calendar, session, key } = await this.vault.read();
    if (calendar !== undefined) return new CalendarLink(calendar);
    throw new Problem(session || key ? "calendarNotSet" : "notConfigured");
  }

  /**
   * Asks Moodle whether the session and the key still work, when the last
   * check is old enough. Nothing is checked unless somebody asks.
   */
  async check(clock: () => number = Date.now): Promise<Secrets> {
    const known = await this.vault.read();
    const isOneDue = [known.session, known.key].some(
      (connection) => connection && isCheckDue(connection.health, clock()),
    );
    if (!isOneDue) return known;

    let session: Session | undefined;
    let key: MoodleKey | undefined;
    // Booked first, so that two agents do not both ask Moodle.
    await this.vault.update((secrets) => {
      const now = clock();
      if (secrets.session && isCheckDue(secrets.session.health, now)) {
        secrets.session.health.attemptedAt = now;
        session = structuredClone(secrets.session);
      }
      if (secrets.key && isCheckDue(secrets.key.health, now)) {
        secrets.key.health.attemptedAt = now;
        key = structuredClone(secrets.key);
      }
    });
    const [checkedSession, keyProblem] = await Promise.all([
      session && checkSession(new MoodleSite(session.site), session.cookies),
      key && checkKey(new MoodleSite(key.site), key.token),
    ]);
    await this.vault.update((secrets) => {
      // Unless the user has signed in again, or changed the key, meanwhile.
      if (
        session &&
        checkedSession &&
        secrets.session?.signedInAt === session.signedInAt &&
        secrets.session.health.attemptedAt === session.health.attemptedAt
      ) {
        keepCookies(secrets, session, checkedSession.cookies);
        report(secrets.session.health, checkedSession.problem);
      }
      if (
        key &&
        keyProblem !== undefined &&
        secrets.key?.token === key.token &&
        secrets.key.health.attemptedAt === key.health.attemptedAt
      ) {
        report(secrets.key.health, keyProblem);
      }
    });
    return this.vault.read();
  }

  /**
   * Lets `use` ask Moodle something with the session, and keeps the cookies
   * that Moodle renewed, even when it fails.
   */
  async withSession<T>(
    signedInAt: number,
    use: (site: MoodleSite, jar: Jar) => Promise<T>,
  ): Promise<T> {
    const { session } = await this.vault.read();
    // Signed out, or signed in again: the answers known so far are over.
    if (session?.signedInAt !== signedInAt) throw new Problem("coursesNotSet");
    if (session.health.problem?.code === "sessionExpired") {
      throw new Problem("signInAgain");
    }
    const jar = new Jar(session.cookies);
    const values = session.cookies.map(({ value }) => value);
    this.#used = [...new Set([...values, ...this.#used])].slice(0, MAX_OLD);
    try {
      return await use(new MoodleSite(session.site), jar);
    } finally {
      if (!isDeepStrictEqual(jar.cookies, session.cookies)) {
        await this.vault.update((secrets) =>
          keepCookies(secrets, session, jar.cookies),
        );
      }
    }
  }

  /** Asks Moodle if the session is really over, and remembers the answer. */
  async confirmSession(signedInAt: number): Promise<void> {
    const now = Date.now();
    const problem = await this.withSession(signedInAt, async (site, jar) => {
      const checked = await checkSession(site, jar.cookies);
      jar.cookies = checked.cookies;
      return checked.problem;
    });
    if (problem?.code !== "sessionExpired") {
      if (problem) throw problem;
      return;
    }
    await this.vault.update(({ session }) => {
      if (session?.signedInAt !== signedInAt) return;
      session.health.attemptedAt = now;
      report(session.health, problem);
    });
    throw new Problem("signInAgain");
  }

  /** What takes our secrets out of a text, in case Moodle repeats them. */
  async secretHider(): Promise<(text: string) => string> {
    const { calendar, session, key } = await this.vault.read();
    const link = this.#link ?? (calendar ? new CalendarLink(calendar) : null);
    const cookies = (session?.cookies ?? []).map(({ value }) => value);
    const secrets = [key?.token ?? "", ...cookies, ...this.#used].filter(
      ({ length }) => length >= MIN_SECRET,
    );
    return (text) => secrets.reduce(withoutSecret, link?.hideIn(text) ?? text);
  }

  /** Moodle has just refused this key: it will not be tried again. */
  async forgetKey(token: string, problem: Problem): Promise<void> {
    const now = Date.now();
    await this.vault.update(({ key }) => {
      if (key?.token !== token) return;
      key.health.attemptedAt = now;
      report(key.health, problem);
    });
  }
}

/** Unless another request, or another sign-in, put newer ones there. */
function keepCookies(secrets: Secrets, before: Session, cookies: Cookie[]) {
  const { session } = secrets;
  if (
    session?.signedInAt === before.signedInAt &&
    isDeepStrictEqual(session.cookies, before.cookies)
  ) {
    session.cookies = cookies;
  }
}

function isCheckDue({ attemptedAt, problem }: Health, now: number): boolean {
  if (problem && FINAL.includes(problem.code)) return false;
  return isDue(attemptedAt, problem !== null, now);
}

function report(health: Health, problem: Problem | null): void {
  health.problem = problem && { code: problem.code, detail: problem.detail };
  if (!problem) health.okAt = health.attemptedAt;
}

/** For a connection that has just been checked. */
export function healthy(now: number): Health {
  return { attemptedAt: now, okAt: now, problem: null };
}
