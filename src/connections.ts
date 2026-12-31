import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { CalendarLink } from "./calendar-link.ts";
import { withoutSecret } from "./cleaning.ts";
import type { DateSource } from "./date-source.ts";
import { checkKey } from "./moodle-key.ts";
import { Pace } from "./pace.ts";
import { Problem } from "./problem.ts";
import { type Checked, checkSession, Jar, QUIET_PAGE } from "./session.ts";
import { SessionDates } from "./session-dates.ts";
import type { Settings } from "./settings.ts";
import { MoodleSite } from "./site.ts";
import { isDue, RETRY_AFTER_MS, wasSetBack } from "./spacing.ts";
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

/** Without knowing how long the site keeps an idle session. */
const PRUDENT_MS = 5 * 60_000;
const MIN_KEEP_MS = 20_000;
const MAX_KEEP_MS = 30 * 60_000;
/** Longer than any message takes to leave. */
const CLAIM_MS = 5 * 60_000;

/**
 * How often to visit the site: twice before it would end the session. A visit
 * that fails is tried again a minute later, and closer visits would be too many
 * requests in a day.
 */
export function keepEveryMs(timeout: number): number {
  if (!timeout) return PRUDENT_MS;
  const half = (timeout * 1000) / 2;
  return Math.min(Math.max(half, MIN_KEEP_MS), MAX_KEEP_MS);
}

interface Due {
  session(session: Session, now: number): boolean;
  key(key: MoodleKey, now: number): boolean;
  page?: string;
}

const WHEN_ASKED: Due = {
  session: ({ health }, now) => isCheckDue(health, now),
  key: ({ health }, now) => isCheckDue(health, now),
};

const TO_KEEP_ALIVE: Due = {
  session: (session, now) => keepWaitMs(session, now) === 0,
  key: () => false,
  page: QUIET_PAGE,
};

/** How long before the next visit. Null when the site has ended it. */
function keepWaitMs(
  { health: { attemptedAt, problem }, timeout }: Session,
  now: number,
): number | null {
  if (problem && FINAL.includes(problem.code)) return null;
  if (wasSetBack(attemptedAt, now)) return 0;
  // Never read yet: the site may end it long before the prudent interval.
  if (!problem && timeout === undefined) return 0;
  const every = problem ? RETRY_AFTER_MS : keepEveryMs(timeout ?? 0);
  return Math.max(attemptedAt + every - now, 0);
}

/** The calendar link, the session and the Moodle key of the user. */
export class Connections {
  readonly vault: Vault;
  readonly #link: CalendarLink | null;
  readonly #pace: Pace;
  /** The cookies used so far: a page can repeat one that is renewed since. */
  #used: string[] = [];

  constructor({
    link,
    vaultFile,
    keyFile,
    paceFile,
  }: Pick<Settings, "link" | "vaultFile" | "keyFile"> & { paceFile?: string }) {
    this.#link = link;
    this.#pace = new Pace(paceFile ?? join(dirname(vaultFile), "requests.db"));
    this.vault = new Vault(vaultFile, keyFile);
  }

  /** The environment comes first: the vault is then not even opened. */
  async calendarLink(): Promise<DateSource> {
    if (this.#link) return this.#link;
    const { calendar, session, key } = await this.vault.read();
    if (calendar !== undefined) return new CalendarLink(calendar);
    if (session) return new SessionDates(session, this, this.#pace);
    throw new Problem(key ? "calendarNotSet" : "notConfigured");
  }

  /**
   * Asks Moodle whether the session and the key still work, when the last
   * check is old enough. Nothing is checked unless somebody asks.
   */
  check(clock: () => number = Date.now): Promise<Secrets> {
    return this.#check(clock, WHEN_ASKED);
  }

  /**
   * Visits the site when it is time to, so that it does not end the session
   * for lack of visits. Returns how long before the next time: null when
   * there is nothing to keep.
   */
  async keepSession(clock: () => number = Date.now): Promise<number | null> {
    const { session } = await this.#check(clock, TO_KEEP_ALIVE);
    return session ? keepWaitMs(session, clock()) : null;
  }

  async #check(clock: () => number, due: Due): Promise<Secrets> {
    const known = await this.vault.read();
    const isOneDue =
      (known.session && due.session(known.session, clock())) ||
      (known.key && due.key(known.key, clock()));
    if (!isOneDue) return known;

    let session: Session | undefined;
    let key: MoodleKey | undefined;
    // Booked first, so that two agents do not both ask Moodle.
    await this.vault.update((secrets) => {
      const now = clock();
      if (secrets.session && due.session(secrets.session, now)) {
        secrets.session.health.attemptedAt = now;
        // Booked: another program must not take it for never read.
        if (due.page) secrets.session.timeout ??= 0;
        session = structuredClone(secrets.session);
      }
      if (secrets.key && due.key(secrets.key, now)) {
        secrets.key.health.attemptedAt = now;
        key = structuredClone(secrets.key);
      }
    });
    const [checkedSession, keyProblem] = await Promise.all([
      session && this.#visit(session, due.page),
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
        // Once a visit to keep alive worked, the delay is known, or not told.
        if (due.page && !checkedSession.problem) {
          secrets.session.timeout = checkedSession.timeout ?? 0;
        }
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
   * A visit that only keeps alive waits for its turn, as any reading does, and
   * takes the cookies of that moment: they may have been renewed meanwhile.
   * Undefined when the session it was for is over.
   */
  async #visit(
    { site, cookies, signedInAt }: Session,
    page: string | undefined,
  ): Promise<Checked | undefined> {
    if (!page) return checkSession(new MoodleSite(site), cookies);
    return this.#pace.turn(() =>
      this.withSession(signedInAt, async (moodle, jar) => {
        const checked = await checkSession(
          moodle,
          jar.cookies,
          undefined,
          page,
        );
        jar.cookies = checked.cookies;
        return checked;
      }).catch((error) => {
        const { code } = error as Partial<Problem>;
        if (code === "signInAgain" || code === "coursesNotSet") {
          return undefined;
        }
        throw error;
      }),
    );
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

  /**
   * Books the message that says the session is over, before it leaves: of the
   * programs that see the cut together, one only sends it. False when it has
   * left, or when another is sending it. A booking that nobody settled, its
   * program killed, lapses.
   */
  async claimCut(signedInAt: number, name: string): Promise<boolean> {
    let isMine = false;
    await this.vault.update(({ session }) => {
      if (session?.signedInAt !== signedInAt) return;
      const claimedAt = session.cutClaims?.[name];
      isMine =
        !session.cutTold?.includes(name) &&
        (claimedAt === undefined || Date.now() - claimedAt > CLAIM_MS);
      if (isMine) {
        session.cutClaims = { ...session.cutClaims, [name]: Date.now() };
      }
    });
    return isMine;
  }

  /** Settles `claimCut`: without `hasLeft`, the message is tried again. */
  async toldCut(
    signedInAt: number,
    name: string,
    hasLeft = true,
  ): Promise<void> {
    await this.vault.update(({ session }) => {
      if (session?.signedInAt !== signedInAt) return;
      delete session.cutClaims?.[name];
      if (hasLeft) {
        session.cutTold = [...new Set([...(session.cutTold ?? []), name])];
      }
    });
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
