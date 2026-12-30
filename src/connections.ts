import { CalendarLink } from "./calendar-link.ts";
import { checkKey } from "./moodle-key.ts";
import { Problem } from "./problem.ts";
import { checkSession } from "./session.ts";
import type { Settings } from "./settings.ts";
import { MoodleSite } from "./site.ts";
import { isDue } from "./spacing.ts";
import {
  type Health,
  type MoodleKey,
  type Secrets,
  type Session,
  Vault,
} from "./vault.ts";

/** Moodle's last word: asking again would not change it. */
const FINAL = ["sessionExpired", "keyRefused"];

/** The calendar link, the session and the Moodle key of the user. */
export class Connections {
  readonly vault: Vault;
  readonly #link: CalendarLink | null;

  constructor({ link, vaultFile, keyFile }: Omit<Settings, "zone">) {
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
        secrets.session.cookies = checkedSession.cookies;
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
