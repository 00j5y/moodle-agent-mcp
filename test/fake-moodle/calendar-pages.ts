import { escapeHtml } from "./course-pages.ts";
import type { FakeCourse, FakeEvent } from "./data.ts";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const endOf = ({ start, minutes = 0 }: FakeEvent) =>
  start.getTime() + minutes * 60_000;

/**
 * The "upcoming events", "day" and "month" pages of Moodle 4.5, for an account
 * set to UTC: the dates from an hour on, a few at a time, all those of one day,
 * or which dates start on each day of one month.
 */
export function calendarPage(
  site: string,
  query: URLSearchParams,
  { events, courses, limit, now }: Shown,
): string {
  const time = Number(query.get("time")) * 1000 || now.getTime();
  if (query.get("view") === "month") return monthPage(time, events);
  const isDay = query.get("view") === "day";
  const from = isDay ? time - (time % DAY_MS) : time - (time % HOUR_MS);
  const days = Number(query.get("lookahead") ?? 21);
  const to = from + (isDay ? DAY_MS - 1 : days * DAY_MS);
  const found = events
    .filter((event) => event.start.getTime() <= to && endOf(event) >= from)
    .sort((a, b) => a.start.getTime() - b.start.getTime() || a.id - b.id)
    .slice(0, isDay ? undefined : limit);
  const blocks = found.map((event) => block(site, event, courses, now));
  return `<div class="calendarwrapper" data-view="${isDay ? "day" : "upcoming"}">
<div class="eventlist my-1">${blocks.join("\n")}</div></div>`;
}

function monthPage(time: number, events: FakeEvent[]): string {
  const date = new Date(time);
  const month = date.getUTCMonth();
  const day = (ms: number) => Math.floor(ms / DAY_MS);
  const cells: string[] = [];
  for (
    let at = Date.UTC(date.getUTCFullYear(), month);
    new Date(at).getUTCMonth() === month;
    at += DAY_MS
  ) {
    const items = events
      .filter((event) => day(event.start.getTime()) <= day(at))
      .filter((event) => day(endOf(event)) >= day(at))
      .map((event) =>
        day(event.start.getTime()) < day(at)
          ? `<li class="events-underway">[${escapeHtml(event.summary)}]</li>`
          : `<li data-region="event-item"><a data-action="view-event" data-event-id="${event.id}" href="#">${escapeHtml(event.summary)}</a></li>`,
      );
    cells.push(
      `<td class="day" data-day-timestamp="${at / 1000}"><div><ul>${items.join("")}</ul></div></td>`,
    );
  }
  return `<div class="calendarwrapper" data-view="month">
<table class="calendarmonth calendartable"><tbody><tr>${cells.join("\n")}</tr></tbody></table></div>`;
}

interface Shown {
  events: FakeEvent[];
  courses: FakeCourse[];
  limit: number;
  now: Date;
}

function block(
  site: string,
  event: FakeEvent,
  courses: FakeCourse[],
  now: Date,
): string {
  const course = courses.find(({ id }) => id === event.courseId);
  const link = course
    ? `<a href="${site}/course/view.php?id=${course.id}">${escapeHtml(course.fullName)}</a>`
    : "";
  // Moodle escapes the title of this attribute twice.
  const title = escapeHtml(escapeHtml(event.summary));
  return `<div class="event mt-3" data-type="event" data-event-id="${event.id}" data-event-title="${title}">
<div class="card"><div class="description card-body">
<div class="row"><div class="col-1"></div><div class="col-11">${when(site, event, now)}</div></div>
<div class="row"><div class="col-1"></div><div class="col-11"><div class="description-content">${escapeHtml(event.description)}</div></div></div>
<div class="row"><div class="col-1"></div><div class="col-11">${link}</div></div>
</div></div></div>`;
}

/** As `calendar_format_event_time` writes it. */
function when(site: string, event: FakeEvent, now: Date): string {
  const start = event.start.getTime();
  const end = endOf(event);
  const day = (time: number) => new Date(time).toISOString().slice(0, 10);
  const clock = (time: number) => new Date(time).toISOString().slice(11, 16);
  const link = (time: number) =>
    `<a href="${site}/calendar/view.php?view=day&amp;time=${Math.floor(time / 1000)}">${day(time)}</a>`;
  if (end === start) return `${link(start)}, ${clock(start)}`;
  if (day(start) === day(end)) {
    return `${link(end)}, <span>${clock(start)} » ${clock(end)}</span>`;
  }
  if (day(start) === day(now.getTime())) {
    return `${clock(start)} » ${link(end)}, ${clock(end)}`;
  }
  return `${link(start)}, ${clock(start)} » <br>${link(end)}, ${clock(end)}`;
}
