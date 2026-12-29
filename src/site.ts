import { isSafe } from "./http.ts";
import { Problem } from "./problem.ts";

/** Pages whose address people copy when asked for the address of the site. */
const KNOWN_PAGES =
  /\/(index\.php|my(\/(index|courses)\.php)?|login(\/index\.php)?|calendar\/(view|export|export_execute)\.php|course\/(index|view)\.php)?\/*$/;

/**
 * A Moodle site. Its cookies and its key are only sent to addresses that
 * `contains` accepts.
 */
export class MoodleSite {
  /** Without a slash at the end. */
  readonly url: string;
  readonly host: string;
  readonly #origin: string;
  readonly #path: string;

  /** `address` can be any well-known page of the site. */
  constructor(address: string) {
    const url = URL.parse(address.trim());
    if (!url || url.username || url.password) throw new Problem("badSite");
    if (!isSafe(url)) throw new Problem("insecureSite");
    this.host = url.hostname;
    this.#origin = url.origin;
    this.#path = url.pathname.replace(KNOWN_PAGES, "");
    this.url = this.#origin + this.#path;
  }

  page(path: string): URL {
    return new URL(this.url + path);
  }

  contains(url: URL): boolean {
    return (
      url.origin === this.#origin && url.pathname.startsWith(`${this.#path}/`)
    );
  }

  /** The path of one of its pages, seen from the top of the site. */
  pathOf(url: URL): string {
    return url.pathname.slice(this.#path.length);
  }

  /** Whether a cookie with this path goes with every page of the site. */
  covers(cookiePath: string): boolean {
    return `${this.#path}/`.startsWith(
      cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`,
    );
  }
}
