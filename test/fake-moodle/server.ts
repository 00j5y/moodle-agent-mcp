import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { isAllowed } from "./allowlist.ts";
import { calendarPage } from "./calendar-pages.ts";
import { CoursePages, escapeHtml, notice } from "./course-pages.ts";
import {
  type FakeCourse,
  type FakeEvent,
  type FakeItem,
  sampleCourses,
  sampleEvents,
} from "./data.ts";
import { toICal } from "./ical.ts";
import { refusal, WebService } from "./web-service.ts";

/** What to break on requests whose path starts with `path`. */
export interface Fault {
  path: string;
  /** Only the requests of the connector, not those of a browser. */
  connectorOnly?: boolean;
  /** Wait before answering. Alone, it is a slow but correct answer. */
  delayMs?: number;
  /** Answer with this HTTP status instead of the real page. */
  status?: number;
  /** With `status`: what to send instead of a plain error page. */
  headers?: OutgoingHttpHeaders;
  body?: string;
  /** Cut the connection: before answering, or halfway through the body. */
  drop?: "before" | "midway";
  /** How many requests to break. Unlimited when absent. */
  times?: number;
}

/** Holds parameter names only: their values can be secrets. */
export interface LoggedRequest {
  at: number;
  method: string;
  path: string;
  params: string[];
  cookies: string[];
  refused: boolean;
  /** Whether it says it comes from the connector. */
  connector: boolean;
}

export interface FakeMoodle {
  /** Site address, without a trailing slash. */
  url: string;
  calendarUrl: string;
  credentials: { username: string; password: string };
  /** The key of a Moodle that gives one to its users. */
  key: string;
  /** How the site offers access by key. "blocked" is Moodle's vague refusal. */
  keyAccess: "on" | "off" | "blocked";
  /** What the key opens. */
  service: Pick<WebService, "functions" | "givesFiles">;
  /** Puts the path of files in the query of their address. */
  filesInQuery: boolean;
  /** Gives a new session cookie with each page, as Moodle can. */
  renewSessions: boolean;
  /** Shows the dashboard to visitors instead of sending them to sign in. */
  openToVisitors: boolean;
  /** Fills the sign-in form in the page, as its user would. */
  signInByItself: boolean | "wrong password";
  /** What the sign-on service gives to the address that it shares with Moodle. */
  signOnCookies: { name: string; path: string }[];
  /**
   * Seconds without a request after which a session ends, told by the pages
   * as M.cfg does. Never, and not told, when zero.
   */
  sessionTimeout: number;
  /** How many dates the list of upcoming events shows at once. */
  upcomingLimit: number;
  /** The id of a date that its month lists but the page of its day lacks. */
  hiddenFromDays: number;
  /** Change these freely during a test: pages follow. */
  courses: FakeCourse[];
  events: FakeEvent[];
  /** The site's clock. Replace it to travel in time. */
  now: () => Date;
  requests: LoggedRequest[];
  /** Every secret it gave: cookies, tickets, keys. Nobody may leak them. */
  secrets: Set<string>;
  addFault(fault: Fault): void;
  clearFaults(): void;
  /** Moodle forgets everyone; single sign-on can still sign them in again. */
  expireSessions(): void;
  /** Moodle and single sign-on both forget everyone: password needed. */
  expireSignOn(): void;
  close(): Promise<void>;
}

interface Reply {
  status: number;
  headers?: OutgoingHttpHeaders;
  body?: string | Buffer;
}

const USER_ID = "4";
const MAX_FORM_BYTES = 4096;

/** Moodle's "recent and next 60 days" calendar export. */
const DAY_MS = 86_400_000;
const EXPORT_DAYS = { before: 5, after: 60 };

/** Some servers obey these as if the request used another method. */
const METHOD_OVERRIDES = [
  "x-http-method-override",
  "x-http-method",
  "x-method-override",
];

export async function startFakeMoodle(
  options: { port?: number; now?: () => Date } = {},
): Promise<FakeMoodle> {
  const now = options.now ?? (() => new Date());
  const secrets = new Set<string>();
  const calendarToken = secret();
  const credentials = { username: "demo", password: "demo" };
  const courses = sampleCourses(now());
  const events = sampleEvents(now());
  const requests: LoggedRequest[] = [];
  let faults: Fault[] = [];

  const sessions = new Set<string>();
  /** When each session last asked for a page, by the site's clock. */
  const seen = new Map<string, number>();
  const signOns = new Set<string>();
  const tickets = new Set<string>();
  const forms = new Set<string>();
  const closing = new AbortController();

  // Without this option, Node refuses a missing Host by itself, unlogged.
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    handle(req, res).catch((error) => {
      if (!closing.signal.aborted) console.error("fake Moodle:", error);
      res.destroy();
    });
  });
  // Node answers these by itself, so they would escape the log.
  server.on("connect", (req, socket) => {
    log({ method: req.method ?? "", path: "(proxy request)", refused: true });
    socket.destroy();
  });
  server.on("checkExpectation", (req, res) => refuse(req, res));
  server.on("clientError", (error: ParserError, socket) => {
    if (error.code?.startsWith("HPE_")) {
      const { method, path } = readRequestLine(error);
      log({ method, path, refused: true });
    }
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const { address, port } = server.address() as AddressInfo;
  const origin = `http://${address}:${port}`;
  const site = `${origin}/moodle`;
  const loginUrl = `${site}/login/index.php`;
  const casUrl = `${origin}/cas/login?service=${encodeURIComponent(loginUrl)}`;

  const pages = new CoursePages(site, () => fake.filesInQuery);
  const service = new WebService(pages, {
    userid: Number(USER_ID),
    username: credentials.username,
  });

  function secret(): string {
    const value = randomBytes(16).toString("hex");
    secrets.add(value);
    return value;
  }

  function log(
    request: Pick<LoggedRequest, "method" | "path" | "refused"> &
      Partial<LoggedRequest>,
  ): void {
    const unknown = { params: [], cookies: [], connector: false };
    requests.push({ at: Date.now(), ...unknown, ...request });
  }

  function logRequest(
    req: IncomingMessage,
    path: string,
    params: string[],
    refused: boolean,
  ): void {
    const cookies = (req.headers.cookie?.split("; ") ?? []).map(
      (pair) => pair.split("=")[0] ?? "",
    );
    const connector = isConnector(req);
    const method = req.method ?? "";
    log({ method, path, params, cookies, refused, connector });
  }

  /** Logs the path as it was received, before any clean-up. */
  function refuse(req: IncomingMessage, res: ServerResponse): void {
    const [path = "", query = ""] = (req.url ?? "").split("?", 2);
    const params = [...new URLSearchParams(query).keys()];
    logRequest(req, path, params, true);
    send(res, {
      status: 403,
      headers: { connection: "close" },
      body: "Refused by the fake Moodle: not on the allowlist\n",
    });
  }

  /** The address, if the request is allowed exactly as it was written. */
  function acceptedUrl(req: IncomingMessage): URL | null {
    const { method = "", url: target = "", headers } = req;
    const url = target.startsWith("/") ? URL.parse(origin + target) : null;
    // A difference means "..", "\\" or the like: the parser changed the path.
    if (url?.href !== origin + target || !isAllowed(method, url)) return null;
    if (!headers.host) return null;
    if (METHOD_OVERRIDES.some((name) => name in headers)) return null;
    const hasBody =
      "transfer-encoding" in headers || Number(headers["content-length"]) > 0;
    return hasBody && method !== "POST" ? null : url;
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const url = acceptedUrl(req);
    if (!url) return refuse(req, res);
    const params = [...url.searchParams.keys()];
    logRequest(req, url.pathname, params, false);

    const fault = takeFault(url.pathname, isConnector(req));
    if (fault?.delayMs) {
      await sleep(fault.delayMs, undefined, { signal: closing.signal });
    }
    if (fault?.drop === "before") {
      res.destroy();
      return;
    }
    const reply = fault?.status
      ? {
          ...page(fault.status, "Fault requested by the test"),
          ...(fault.headers && { headers: fault.headers }),
          ...(fault.body !== undefined && { body: fault.body }),
        }
      : await route(req, url);
    send(res, reply, fault?.drop === "midway");
  }

  function takeFault(path: string, connector: boolean): Fault | undefined {
    const fault = faults.find(
      (candidate) =>
        path.startsWith(candidate.path) &&
        (connector || !candidate.connectorOnly),
    );
    if (fault?.times !== undefined) {
      fault.times -= 1;
      if (fault.times <= 0) faults = faults.filter((other) => other !== fault);
    }
    return fault;
  }

  function route(req: IncomingMessage, url: URL): Reply | Promise<Reply> {
    if (url.pathname === "/cas/login") {
      return req.method === "POST"
        ? submitCasForm(req, url)
        : casLogin(req, url);
    }
    // The calendar link works without a session, as on a real site.
    if (url.pathname === "/moodle/calendar/export_execute.php") {
      return calendar(url);
    }
    // So does the access by key.
    if (url.pathname === "/moodle/webservice/rest/server.php") {
      return webService(url);
    }
    if (url.pathname.startsWith("/moodle/webservice/pluginfile.php")) {
      return downloadWithKey(url);
    }
    const session = cookie(req, "MoodleSession");
    endIdle(session);
    const signedIn = sessions.has(session);
    if (url.pathname === "/moodle/login/index.php") {
      return moodleLogin(url, signedIn);
    }
    if (url.pathname === "/moodle/my/" && !signedIn && fake.openToVisitors) {
      return page(200, "Dashboard", `<a href="${loginUrl}">Log in</a>`);
    }
    if (!signedIn) return redirect(loginUrl);
    const reply = signedInPage(url);
    if (!fake.renewSessions) return reply;
    sessions.delete(session);
    const renewed = secret();
    sessions.add(renewed);
    seen.set(renewed, fake.now().getTime());
    const headers = { ...reply.headers, "set-cookie": sessionCookie(renewed) };
    return { ...reply, headers };
  }

  function endIdle(session: string): void {
    if (!sessions.has(session)) return;
    const time = fake.now().getTime();
    const last = seen.get(session) ?? time;
    if (fake.sessionTimeout && time - last > fake.sessionTimeout * 1000) {
      sessions.delete(session);
      return;
    }
    seen.set(session, time);
  }

  function preferences(): Reply {
    const { sessionTimeout: timeout } = fake;
    const config = timeout
      ? `<script>M.cfg = {"sessiontimeout":"${timeout}","sessiontimeoutwarning":"60"};</script>`
      : "";
    return memberPage("Preferences", config);
  }

  function signedInPage(url: URL): Reply {
    const id = url.searchParams.get("id");
    switch (url.pathname) {
      case "/moodle/my/":
        return dashboard();
      case "/moodle/user/preferences.php":
        return preferences();
      case "/moodle/calendar/view.php": {
        const { events, courses, upcomingLimit: limit } = fake;
        const shown = {
          events:
            url.searchParams.get("view") === "month"
              ? events
              : events.filter(({ id }) => id !== fake.hiddenFromDays),
          courses,
          limit,
          now: fake.now(),
        };
        return memberPage(
          "Calendar",
          calendarPage(site, url.searchParams, shown),
        );
      }
      case "/moodle/user/profile.php":
        return memberPage("Demo Student", pages.profile(myCourses()));
      case "/moodle/course/view.php":
        return coursePage(id, url.searchParams.get("section"));
    }
    const type = /^\/moodle\/mod\/(\w+)\//.exec(url.pathname)?.[1];
    return type === undefined ? download(url) : itemPage(type, id);
  }

  // --- Single sign-on ---

  function casLogin(req: IncomingMessage, url: URL): Reply {
    if (url.searchParams.get("service") !== loginUrl) {
      return page(403, "Service not authorised");
    }
    return signOns.has(cookie(req, "TGC")) ? grantTicket() : casForm(200);
  }

  async function submitCasForm(req: IncomingMessage, url: URL): Promise<Reply> {
    if (url.searchParams.get("service") !== loginUrl) {
      return page(403, "Service not authorised");
    }
    const form = await readForm(req);
    if (!form) return page(413, "Form too large");
    const freshForm = forms.delete(form.get("execution") ?? "");
    if (
      !freshForm ||
      form.get("username") !== credentials.username ||
      form.get("password") !== credentials.password
    ) {
      return casForm(401);
    }
    const signOn = secret();
    signOns.add(signOn);
    return grantTicket({
      "set-cookie": `TGC=${signOn}; Path=/cas/; HttpOnly`,
    });
  }

  function casForm(status: number): Reply {
    const execution = secret();
    forms.add(execution);
    const form = page(
      status,
      "Single sign-on",
      `<form method="post">
<input name="username"><input name="password" type="password">
<input name="execution" type="hidden" value="${execution}">
<button>Sign in</button></form>${fake.signInByItself && status === 200 ? fillForm() : ""}`,
    );
    const cookies = fake.signOnCookies.map(
      ({ name, path }) => `${name}=${secret()}; Path=${path}; HttpOnly`,
    );
    return { ...form, headers: { ...form.headers, "set-cookie": cookies } };
  }

  function fillForm(): string {
    const { username } = credentials;
    const isWrong = fake.signInByItself === "wrong password";
    const password = isWrong ? "wrong" : credentials.password;
    return `<script>
const form = document.forms[0];
form.username.value = ${JSON.stringify(username)};
form.password.value = ${JSON.stringify(password)};
form.submit();
</script>`;
  }

  function grantTicket(headers: OutgoingHttpHeaders = {}): Reply {
    const ticket = `ST-${secret()}`;
    tickets.add(ticket);
    return {
      status: 302,
      headers: { ...headers, location: `${loginUrl}?ticket=${ticket}` },
    };
  }

  // --- Moodle ---

  function moodleLogin(url: URL, signedIn: boolean): Reply {
    const ticket = url.searchParams.get("ticket");
    if (ticket === null) {
      if (signedIn) return redirect(`${site}/my/`);
      // Moodle gives visitors a cookie too: having one proves nothing.
      return {
        status: 302,
        headers: { "set-cookie": sessionCookie(secret()), location: casUrl },
      };
    }
    if (!tickets.delete(ticket)) return page(401, "Authentication failed");
    const session = secret();
    sessions.add(session);
    seen.set(session, fake.now().getTime());
    return redirect(`${site}/my/`, { "set-cookie": sessionCookie(session) });
  }

  /** What every page has once signed in. */
  function memberPage(title: string, content: string, id = ""): Reply {
    const signOut = `<a href="${site}/login/logout.php?sesskey=${secret()}">Log out</a>`;
    return page(200, title, content + signOut, id);
  }

  function myCourses(): FakeCourse[] {
    return courses.filter(({ access }) => access === undefined);
  }

  function dashboard(): Reply {
    const items = myCourses().map(
      ({ id, fullName }) =>
        `<li><a href="${site}/course/view.php?id=${id}">${escapeHtml(fullName)}</a></li>`,
    );
    return memberPage("My courses", `<ul>${items.join("\n")}</ul>`);
  }

  function coursePage(id: string | null, section: string | null): Reply {
    const course = courses.find((course) => `${course.id}` === id);
    if (!course) return page(404, "Course not found");
    if (course.access === "hidden") {
      return memberPage("Notice", notice("This course is hidden."));
    }
    if (course.access) return redirect(`${site}/enrol/index.php?id=${id}`);
    const item = course.sections[0]?.items[0];
    if (course.shows === "one item" && item) {
      return redirect(`${site}/mod/${item.type}/view.php?id=${item.id}`);
    }
    const only = section === null ? null : Number(section);
    return memberPage(course.fullName, pages.course(course, only));
  }

  function findItem(id: string | null): FakeItem | undefined {
    return myCourses()
      .flatMap(({ sections }) => sections)
      .flatMap(({ items }) => items)
      .find((item) => `${item.id}` === id);
  }

  function itemPage(type: string, id: string | null): Reply {
    const item = findItem(id);
    if (item?.type !== type) return page(404, "Item not found");
    if (item.restriction !== undefined) {
      return memberPage("Notice", notice("Not available."));
    }
    const [file] = item.files ?? [];
    if (type === "resource" && file) {
      return redirect(pages.fileAddress(item, file));
    }
    return memberPage(item.name, pages.item(item), `page-mod-${type}-view`);
  }

  function download(url: URL): Reply {
    const inPath = /\/pluginfile\.php(\/.+)/.exec(url.pathname)?.[1];
    const path = inPath
      ? decodeURIComponent(inPath)
      : (url.searchParams.get("file") ?? "");
    const [, id, , , , ...names] = path.split("/");
    const item = findItem(id ?? "");
    const name = names.join("/");
    const file =
      item?.type === "page" && name === "index.html"
        ? { name, type: "text/html", body: item.html ?? "" }
        : item?.files?.find((file) => file.name === name);
    if (!file || item?.restriction !== undefined) {
      return page(404, "File not found");
    }
    if (file.leadsTo) return redirect(file.leadsTo);
    return {
      status: 200,
      headers: {
        "content-type": file.type,
        // Moodle sends the raw UTF-8 name, without the RFC 5987 encoding.
        "content-disposition": `inline; filename="${Buffer.from(names.at(-1) ?? "").toString("latin1")}"`,
      },
      body: file.body,
    };
  }

  function downloadWithKey(url: URL): Reply {
    const refused =
      url.searchParams.get("token") !== fake.key
        ? "invalidtoken"
        : fake.keyAccess !== "on" || !service.givesFiles
          ? "accessexception"
          : null;
    if (!refused) return download(url);
    // Moodle really answers 200 here too.
    return json({ error: "Refused for demo", errorcode: refused });
  }

  /** Moodle answers 200 to nearly everything here, even its refusals. */
  function webService(url: URL): Reply {
    if (fake.keyAccess === "off") return { status: 403 };
    if (url.searchParams.get("wstoken") !== fake.key) {
      return json(refusal("invalidtoken"));
    }
    return json(
      fake.keyAccess === "blocked"
        ? refusal("accessexception")
        : service.answer(courses, url.searchParams),
    );
  }

  function json(answer: unknown): Reply {
    return {
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(answer),
    };
  }

  function calendar(url: URL): Reply {
    if (
      url.searchParams.get("userid") !== USER_ID ||
      url.searchParams.get("authtoken") !== calendarToken
    ) {
      // Moodle really answers 200 here.
      return {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
        body: "Invalid authentication",
      };
    }
    const time = fake.now().getTime();
    const exported =
      url.searchParams.get("preset_time") === "recentupcoming"
        ? events.filter(
            ({ start }) =>
              start.getTime() >= time - EXPORT_DAYS.before * DAY_MS &&
              start.getTime() <= time + EXPORT_DAYS.after * DAY_MS,
          )
        : events;
    return {
      status: 200,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": "attachment; filename=icalexport.ics",
      },
      body: toICal(exported, courses, site.replace("http://", ""), fake.now()),
    };
  }

  const fake: FakeMoodle = {
    url: site,
    calendarUrl: `${site}/calendar/export_execute.php?userid=${USER_ID}&authtoken=${calendarToken}&preset_what=all&preset_time=recentupcoming`,
    credentials,
    key: secret(),
    keyAccess: "on",
    service,
    filesInQuery: false,
    renewSessions: false,
    openToVisitors: false,
    sessionTimeout: 0,
    upcomingLimit: 10,
    hiddenFromDays: 0,
    signInByItself: false,
    signOnCookies: [{ name: "JSESSIONID", path: "/" }],
    courses,
    events,
    now,
    requests,
    secrets,
    addFault: (fault) => void faults.push({ ...fault }),
    clearFaults: () => {
      faults = [];
    },
    expireSessions: () => sessions.clear(),
    expireSignOn: () => {
      sessions.clear();
      signOns.clear();
      tickets.clear();
    },
    close: () => {
      closing.abort();
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
  return fake;
}

interface ParserError extends Error {
  code?: string;
  rawPacket?: Buffer;
  bytesParsed?: number;
}

/** Finds what a request Node could not parse was asking for. */
function readRequestLine(error: ParserError): { method: string; path: string } {
  const packet = error.rawPacket?.toString("latin1") ?? "";
  // Earlier requests in the same packet were fine: start after them.
  const previous = packet.lastIndexOf("\r\n\r\n", error.bytesParsed ?? 0);
  const [, method = "", path = "(malformed)"] =
    /^([A-Za-z]+) (\/[^\s?]*)/.exec(
      packet.slice(previous < 0 ? 0 : previous + 4),
    ) ?? [];
  return { method, path };
}

function send(res: ServerResponse, reply: Reply, cutMidway = false): void {
  const body = Buffer.from(reply.body ?? "");
  res.writeHead(reply.status, {
    ...reply.headers,
    "content-length": body.length,
  });
  if (cutMidway) {
    res.write(body.subarray(0, body.length / 2), () => res.destroy());
  } else {
    res.end(body);
  }
}

function page(status: number, title: string, content = "", id = ""): Reply {
  const safeTitle = escapeHtml(title);
  return {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body id="${id}"><h1>${safeTitle}</h1>${content}</body></html>
`,
  };
}

function redirect(location: string, headers: OutgoingHttpHeaders = {}): Reply {
  return { status: 303, headers: { ...headers, location } };
}

function sessionCookie(value: string): string {
  return `MoodleSession=${value}; Path=/moodle/; HttpOnly`;
}

function cookie(req: IncomingMessage, name: string): string {
  const pair = req.headers.cookie
    ?.split("; ")
    .find((candidate) => candidate.startsWith(`${name}=`));
  return pair?.slice(name.length + 1) ?? "";
}

async function readForm(
  req: IncomingMessage,
): Promise<URLSearchParams | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_FORM_BYTES) return undefined;
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

function isConnector(req: IncomingMessage): boolean {
  return req.headers["user-agent"] === "moodle-agent-mcp";
}
