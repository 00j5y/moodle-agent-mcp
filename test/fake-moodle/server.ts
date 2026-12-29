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
import {
  type FakeCourse,
  type FakeEvent,
  sampleCourses,
  sampleEvents,
} from "./data.ts";
import { toICal } from "./ical.ts";

/** What to break on requests whose path starts with `path`. */
export interface Fault {
  path: string;
  /** Wait before answering. Alone, it is a slow but correct answer. */
  delayMs?: number;
  /** Answer with this HTTP status instead of the real page. */
  status?: number;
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
  refused: boolean;
}

export interface FakeMoodle {
  /** Site address, without a trailing slash. */
  url: string;
  calendarUrl: string;
  credentials: { username: string; password: string };
  /** Change these freely during a test: pages follow. */
  courses: FakeCourse[];
  events: FakeEvent[];
  requests: LoggedRequest[];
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

export async function startFakeMoodle(port = 0): Promise<FakeMoodle> {
  const calendarToken = secret();
  const credentials = { username: "demo", password: "demo" };
  const courses = sampleCourses();
  const events = sampleEvents();
  const requests: LoggedRequest[] = [];
  let faults: Fault[] = [];

  const sessions = new Set<string>();
  const signOns = new Set<string>();
  const tickets = new Set<string>();
  const forms = new Set<string>();
  const closing = new AbortController();

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!closing.signal.aborted) console.error("fake Moodle:", error);
      res.destroy();
    });
  });
  server.on("connect", (req, socket) => {
    log(req.method ?? "", "(proxy request)", [], true);
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const site = `${origin}/moodle`;
  const loginUrl = `${site}/login/index.php`;
  const casUrl = `${origin}/cas/login?service=${encodeURIComponent(loginUrl)}`;

  function log(
    method: string,
    path: string,
    params: string[],
    refused: boolean,
  ): void {
    requests.push({ at: Date.now(), method, path, params, refused });
  }

  async function handle(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = req.method ?? "";
    const target = req.url ?? "";
    // "//host/…" and "http://host/…" would change host once parsed.
    const url = /^\/(?!\/)/.test(target) ? URL.parse(target, origin) : null;
    const accepted = url !== null && isAllowed(method, url);
    log(
      method,
      url?.pathname ?? "(malformed)",
      url ? [...url.searchParams.keys()] : [],
      !accepted,
    );
    if (!accepted) {
      return send(res, {
        status: 403,
        headers: { connection: "close" },
        body: "Refused by the fake Moodle: not on the allowlist\n",
      });
    }

    const fault = takeFault(url.pathname);
    if (fault?.delayMs) {
      await sleep(fault.delayMs, undefined, { signal: closing.signal });
    }
    if (fault?.drop === "before") {
      res.destroy();
      return;
    }
    const reply = fault?.status
      ? page(fault.status, "Fault requested by the test")
      : await route(req, url);
    send(res, reply, fault?.drop === "midway");
  }

  function takeFault(path: string): Fault | undefined {
    const fault = faults.find((candidate) => path.startsWith(candidate.path));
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
    const signedIn = sessions.has(cookie(req, "MoodleSession"));
    if (url.pathname === "/moodle/login/index.php") {
      return moodleLogin(url, signedIn);
    }
    if (!signedIn) return redirect(loginUrl);
    if (url.pathname === "/moodle/my/") return dashboard();
    if (url.pathname === "/moodle/course/view.php") return coursePage(url);
    if (url.pathname === "/moodle/mod/resource/view.php") {
      return resourcePage(url);
    }
    return download(url);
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
    return page(
      status,
      "Single sign-on",
      `<form method="post">
<input name="username"><input name="password" type="password">
<input name="execution" type="hidden" value="${execution}">
<button>Sign in</button></form>`,
    );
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
    return redirect(`${site}/my/`, { "set-cookie": sessionCookie(session) });
  }

  function dashboard(): Reply {
    const items = courses.map(
      ({ id, fullName }) =>
        `<li><a href="${site}/course/view.php?id=${id}">${escapeHtml(fullName)}</a></li>`,
    );
    return page(200, "My courses", `<ul>${items.join("\n")}</ul>`);
  }

  function coursePage(url: URL): Reply {
    const course = courses.find(
      ({ id }) => `${id}` === url.searchParams.get("id"),
    );
    if (!course) return page(404, "Course not found");
    const items = course.files.map(
      ({ id, name }) =>
        `<li><a href="${site}/mod/resource/view.php?id=${id}">${escapeHtml(name)}</a></li>`,
    );
    return page(200, course.fullName, `<ul>${items.join("\n")}</ul>`);
  }

  function findFile(id: string | null) {
    return courses
      .flatMap(({ files }) => files)
      .find((file) => `${file.id}` === id);
  }

  function resourcePage(url: URL): Reply {
    const file = findFile(url.searchParams.get("id"));
    if (!file) return page(404, "File not found");
    return redirect(
      `${site}/pluginfile.php/${file.id}/mod_resource/content/1/${encodeURIComponent(file.name)}`,
    );
  }

  function download(url: URL): Reply {
    const [, , , id, , , , name] = url.pathname.split("/");
    const file = findFile(id ?? null);
    if (!file || encodeURIComponent(file.name) !== name) {
      return page(404, "File not found");
    }
    return {
      status: 200,
      headers: {
        "content-type": file.type,
        // Moodle sends the raw UTF-8 name, without the RFC 5987 encoding.
        "content-disposition": `inline; filename="${Buffer.from(file.name).toString("latin1")}"`,
      },
      body: file.body,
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
    return {
      status: 200,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": "attachment; filename=icalexport.ics",
      },
      body: toICal(events, courses, site.replace("http://", "")),
    };
  }

  return {
    url: site,
    calendarUrl: `${site}/calendar/export_execute.php?userid=${USER_ID}&authtoken=${calendarToken}&preset_what=all&preset_time=recentupcoming`,
    credentials,
    courses,
    events,
    requests,
    addFault: (fault) => void faults.push({ ...fault }),
    clearFaults: () => {
      faults = [];
    },
    expireSessions: () => sessions.clear(),
    expireSignOn: () => {
      sessions.clear();
      signOns.clear();
    },
    close: () => {
      closing.abort();
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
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

function page(status: number, title: string, content = ""): Reply {
  const safeTitle = escapeHtml(title);
  return {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
    body: `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${safeTitle}</title></head>
<body><h1>${safeTitle}</h1>${content}</body></html>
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

function secret(): string {
  return randomBytes(16).toString("hex");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
