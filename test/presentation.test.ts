import assert from "node:assert/strict";
import { test } from "node:test";
import { CalendarLink } from "../src/calendar-link.ts";
import type { KnownEvent } from "../src/changes.ts";
import { clean, withoutSecret } from "../src/cleaning.ts";
import { messagesFor } from "../src/messages.ts";
import { Presentation } from "../src/presentation.ts";
import type { Notice } from "../src/reminders.ts";
import type { CalendarState } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";

const NOW = Date.parse("2027-03-20T12:00:00Z");
const paris = new TimeZone("Europe/Paris");
const link = new CalendarLink(
  "https://moodle.example.org/sub/calendar/export_execute.php?userid=4&authtoken=0123456789abcdef",
);
const state: CalendarState = {
  attemptedAt: NOW,
  running: false,
  firstReadAt: NOW,
  readAt: NOW,
  unreadable: 0,
  incomplete: false,
  requests: 0,
  aliveAt: NOW,
  problem: null,
};

function event(changes: Partial<KnownEvent> = {}): KnownEvent {
  return {
    id: "0123456789ab",
    uid: "1",
    title: "TP1",
    description: "",
    course: "",
    start: "2027-03-26T22:59:00.000Z",
    end: null,
    isAbsent: false,
    missingSince: null,
    ...changes,
  };
}

function deadlines(events: KnownEvent[], now = NOW) {
  const present = new Presentation(messagesFor("en"), paris, now, link);
  return JSON.parse(present.deadlines(state, events, 366));
}

test("no invisible character gets through, and visible ones stay", () => {
  const titleOf = (title: string) =>
    deadlines([event({ title })]).deadlines[0].title;
  const hidden = [
    0x07, 0xad, 0x34f, 0x115f, 0x1160, 0x17b4, 0x180b, 0x200b, 0x2028, 0x202e,
    0x2800, 0x3164, 0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0x1d159, 0xe0041, 0xe0100,
    0xe01ef,
  ];
  for (const code of hidden) {
    const character = String.fromCodePoint(code);
    const title = titleOf(`a${character}b`);
    assert.match(title, /^a ?b$/, `U+${code.toString(16)}`);
  }
  for (const text of ["Résumé n° 1", "日本語 한국어 العربية", "TP 🌍 ½ ⠿"]) {
    assert.equal(titleOf(text), text);
  }
  assert.equal(titleOf("❤\ufe0f TP"), "❤ TP", "no gap after an emoji");
});

test("a very long text is cut without waiting", () => {
  const long = 5_000_000;
  for (const [part, shown] of [
    ["a", `${"a".repeat(20)}…`],
    ["un mot ", "un mot un mot un mot…"],
    ["🌍", `${"🌍".repeat(20)}…`],
  ] as const) {
    const text = part.repeat(long / part.length);
    // The best of a few times: other programs can slow one down.
    const times = [1, 2, 3, 4, 5].map(() => {
      const start = performance.now();
      assert.equal(clean(text, 20), shown);
      return performance.now() - start;
    });
    assert.ok(Math.min(...times) < 200, `${part}: ${times} ms`);
  }
  assert.equal(clean("\u200b".repeat(long), 20), "");
  assert.equal(clean("\u200b ".repeat(long / 2), 20), "");
  // What is seen after a lot that is not, and a secret where it is cut.
  assert.equal(clean(`${"\u200b".repeat(60_000)}end`, 20), "end");
  const hide = (text: string) => withoutSecret(text, "0123456789abcdef");
  for (const blanks of [49_980, 49_988, 49_992, 49_999, 50_000]) {
    const text = `${"\ufe0f".repeat(blanks)}0123456789abcdef ${"b".repeat(9)}`;
    assert.equal(clean(text, 20, hide), "… bbbbbbbbb", `${blanks}`);
  }
});

test("a whole day ends at midnight, even when the clocks change", () => {
  for (const [day, midnight] of [
    ["2027-03-27", "2027-03-27T23:00:00Z"],
    ["2027-03-28", "2027-03-28T22:00:00Z"], // 23 hours
    ["2027-10-31", "2027-10-31T23:00:00Z"], // 25 hours
  ] as const) {
    const listed = (now: number) =>
      deadlines([event({ start: day })], now).deadlines.length;
    const end = Date.parse(midnight);
    assert.deepEqual([listed(end - 1), listed(end)], [1, 0], day);
  }
});

test("a date over several days lasts until the end of the last one", () => {
  // iCal gives the day after as the end.
  const trip = event({ start: "2027-03-19", end: "2027-03-22" });
  const midnight = Date.parse("2027-03-21T23:00:00Z");
  const [shown] = deadlines([trip], midnight - 1).deadlines;
  assert.equal(shown.start, "2027-03-19");
  assert.equal(shown.end, "2027-03-21");
  assert.equal(deadlines([trip], midnight).deadlines.length, 0);
});

test("long lists are cut, and the answer says by how much", () => {
  const list = (count: number) =>
    Array.from({ length: count }, (_, index) => event({ uid: `${index}` }));
  const changes = (count: number) => {
    const present = new Presentation(messagesFor("en"), paris, NOW);
    const added = { kind: "added", detectedAt: NOW, before: null } as const;
    const all = list(count).map((after, id) => ({ ...added, id, after }));
    return JSON.parse(present.changes(state, all));
  };
  for (const [count, shown, notShown] of [
    [50, 50, undefined],
    [53, 50, 3],
  ] as const) {
    const dates = deadlines(list(count));
    assert.equal(dates.deadlines.length, shown);
    assert.equal(dates.notShown, notShown);
    const told = changes(count);
    assert.equal(told.changes.length, shown);
    assert.equal(told.notShown, notShown);
  }
});

test("a cut text says so, and where to read it whole", () => {
  const exact = event({ description: "x".repeat(500), title: "t".repeat(200) });
  const own = event({ description: "Read chapter 1…" });
  for (const date of [event(), exact, own]) {
    const { cut, deadlines: shown } = deadlines([date]);
    assert.equal(cut, undefined);
    assert.equal(shown[0].wholeTextAt, undefined);
  }

  const page = "https://moodle.example.org/sub/calendar/view.php";
  const address = `${page}?view=day&time=1806101940`;
  const long = `${"x".repeat(500)} Due on Monday instead.`;
  const uid = "12@moodle.example.org";
  for (const changes of [
    { description: long },
    { title: long },
    { course: long },
  ]) {
    const answer = deadlines([event(), event({ uid, ...changes })]);
    assert.match(answer.cut, /are cut here.*read_course_item.*`wholeTextAt`/);
    const [whole, cut] = answer.deadlines;
    assert.equal(whole.wholeTextAt, undefined);
    assert.equal(cut.wholeTextAt, address);
  }

  // Nothing of what names a date goes in the address.
  const [other] = deadlines([
    event({ uid: "12&a=b", description: long }),
  ]).deadlines;
  assert.equal(other.wholeTextAt, address);
});

test("changes and reminders tell about cut texts too", () => {
  const present = new Presentation(messagesFor("en"), paris, NOW, link);
  const short = event({ description: "x".repeat(900) });
  const long = event({ title: "x".repeat(201) });
  const change = { id: 1, kind: "renamed", detectedAt: NOW } as const;
  const due = (event: KnownEvent) =>
    [{ kind: "due", event, before: null }] as Notice[];

  for (const [before, after, isCut] of [
    [short, short, false],
    [short, long, true],
    [long, short, true],
  ] as const) {
    const told = JSON.parse(
      present.changes(state, [{ ...change, before, after }]),
    );
    assert.equal(/are cut here/.test(told.cut), isCut);
  }
  for (const [date, isCut] of [
    [short, false], // Its description is not part of a reminder.
    [long, true],
  ] as const) {
    const shown = JSON.parse(present.pending(state, due(date), 0));
    const marked = JSON.parse(present.marked(state, date, true));
    for (const [{ cut }, { wholeTextAt }] of [
      [shown, shown.reminders[0]],
      [marked, marked.deadline],
    ]) {
      assert.equal(/are cut here/.test(cut), isCut);
      assert.equal(/^https:.*view=day/.test(wholeTextAt), isCut);
    }
    const { notes } = present.message(state, due(date));
    assert.equal(/are cut here/.test(notes.join()), isCut);
  }
});
