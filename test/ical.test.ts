import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCalendar } from "../src/ical.ts";
import { Problem } from "../src/problem.ts";
import { instantOf, TimeZone } from "../src/timezone.ts";

const paris = new TimeZone("Europe/Paris");

function calendar(...events: string[][]): string {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    ...events.flatMap((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]),
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

function startOf(...lines: string[]): string | undefined {
  return parseCalendar(calendar(["UID:1", ...lines]), paris).events[0]?.start;
}

test("reads folded lines, escaped characters and accents", () => {
  const text = calendar([
    "UID:7@moodle.example.org/moodle",
    // Moodle leaves a line holding a single tab after a folded value.
    "SUMMARY:Compte rendu « réseau étoi\r\n\tlé »\\, partie 1\\; à rendre\r\n\t",
    "DESCRIPTION:Un chemin C:\\\\notes\\nDeux\\Nlignes : fin",
    "DTSTART:20270326T225900Z",
    "DTEND:20270326T225900Z",
    'CATEGORIES;X-NOTE="a:b;c":RÉSEAU\\,1',
  ]);
  assert.deepEqual(parseCalendar(text, paris), {
    events: [
      {
        uid: "7@moodle.example.org/moodle",
        title: "Compte rendu « réseau étoilé », partie 1; à rendre",
        description: "Un chemin C:\\notes\nDeux\nlignes : fin",
        course: "RÉSEAU,1",
        start: "2027-03-26T22:59:00.000Z",
        end: null,
      },
    ],
    unreadable: 0,
  });
});

test("a title keeps other marks of a new line, which do not end it", () => {
  for (const mark of ["\u2028", "\u2029", "\u0085", "\r", "\v"]) {
    const title = `TP1${mark}Réseaux`;
    const lines = [`UID:1`, `SUMMARY:${title}`, "DTSTART:20270326T225900Z"];
    const { events } = parseCalendar(calendar(lines), paris);
    assert.equal(events[0]?.title, title, JSON.stringify(mark));
  }
});

test("shows titles and courses as a browser would, decoded once", () => {
  const read = (text: string) => {
    const lines = ["SUMMARY", "CATEGORIES", "DESCRIPTION"].map(
      (name) => `${name}:${text}`,
    );
    const [event] = parseCalendar(
      calendar(["UID:1", ...lines, "DTSTART:20270326T225900Z"]),
      paris,
    ).events;
    assert.equal(event?.description, text, "Moodle sends this one as text");
    assert.equal(event?.course, event?.title);
    return event?.title;
  };
  for (const [sent, shown] of [
    ["graphes &amp; chemins", "graphes & chemins"],
    ["si n &lt; 10 et p &gt; 2", "si n < 10 et p > 2"],
    ["&quot;TP&quot; l&#039;un&#x2019;", '"TP" l\'un\u2019'],
    ["&#128640;", "🚀"],
    // Once, never twice: this is the text of somebody who writes about HTML.
    ["&amp;lt;b&amp;gt;", "&lt;b&gt;"],
    ["&amp;amp;", "&amp;"],
    ["R&D & co", "R&D & co"],
    ["&unknown; &#0; &#10; &#27; &#55296; &#9999999;", null],
  ] as const) {
    assert.equal(read(sent), shown ?? sent);
  }
});

test("reads a line cut anywhere, even inside a character", () => {
  const title = "Résumé 🌍 à rendre";
  const whole = Buffer.from(
    calendar(["UID:1", `SUMMARY:${title}`, "DTSTART:20270326T225900Z"]),
  );
  const start = whole.indexOf("SUMMARY:");
  for (const fold of ["\r\n ", "\n\t"]) {
    for (let cut = start + 1; cut < whole.indexOf("\r\nDTSTART"); cut++) {
      const folded = Buffer.concat([
        whole.subarray(0, cut),
        Buffer.from(fold),
        whole.subarray(cut),
      ]);
      const [event] = parseCalendar(folded, paris).events;
      assert.equal(event?.title, title, `cut at byte ${cut - start}`);
    }
  }
});

test("refuses bytes that are not text", () => {
  const text = calendar(["UID:1", "SUMMARY:é", "DTSTART:20270326T225900Z"]);
  assert.throws(
    () => parseCalendar(Buffer.from(text, "latin1"), paris),
    (error) => error instanceof Problem && error.code === "notCalendar",
  );
});

test("reads UTC, zoned, zoneless and whole-day dates", () => {
  assert.equal(startOf("DTSTART:20270326T225900Z"), "2027-03-26T22:59:00.000Z");
  assert.equal(
    startOf("DTSTART;TZID=America/New_York:20270326T090000"),
    "2027-03-26T13:00:00.000Z",
  );
  assert.equal(
    startOf('DTSTART;TZID="Europe/Paris":20270329T235900'),
    "2027-03-29T21:59:00.000Z",
  );
  assert.equal(startOf("DTSTART:20270326T090000"), "2027-03-26T08:00:00.000Z");
  assert.equal(startOf("DTSTART;VALUE=DATE:20270326"), "2027-03-26");

  const [days] = parseCalendar(
    calendar([
      "UID:1",
      "DTSTART;VALUE=DATE:20270326",
      "DTEND;VALUE=DATE:20270328",
    ]),
    paris,
  ).events;
  assert.equal(days?.end, "2027-03-28");
});

test("times stay right around both clock changes", () => {
  // Paris: 28 March 2027 at 01:00 UTC, then 31 October 2027 at 01:00 UTC.
  for (const [instant, local] of [
    ["2027-03-28T00:59:59.000Z", "2027-03-28T01:59:59+01:00"],
    ["2027-03-28T01:00:00.000Z", "2027-03-28T03:00:00+02:00"],
    ["2027-10-31T00:59:59.000Z", "2027-10-31T02:59:59+02:00"],
    ["2027-10-31T01:00:00.000Z", "2027-10-31T02:00:00+01:00"],
  ] as const) {
    assert.equal(paris.toIso(Date.parse(instant)), local);
  }
  for (const [local, instant] of [
    ["20270328T015900", "2027-03-28T00:59:00.000Z"],
    ["20270328T030000", "2027-03-28T01:00:00.000Z"],
    // Skipped by the clocks: read with the offset from before.
    ["20270328T023000", "2027-03-28T01:30:00.000Z"],
    // Happens twice: the first one.
    ["20271031T023000", "2027-10-31T00:30:00.000Z"],
    ["20271031T030000", "2027-10-31T02:00:00.000Z"],
  ] as const) {
    assert.equal(startOf(`DTSTART;TZID=Europe/Paris:${local}`), instant);
  }
  // Each whole day starts at its own midnight.
  assert.equal(
    instantOf("2027-03-29", paris) - instantOf("2027-03-28", paris),
    23 * 3_600_000,
  );
  assert.equal(
    new TimeZone("America/St_Johns").toIso(Date.parse("2027-01-01T00:00:00Z")),
    "2026-12-31T20:30:00-03:30",
  );
});

test("counts the entries it cannot understand instead of guessing", () => {
  const good = ["UID:1", "DTSTART:20270326T225900Z"];
  for (const bad of [
    ["DTSTART:20270326T225900Z"],
    ["UID:2"],
    ["UID:2", "DTSTART:20270231T100000Z"],
    ["UID:2", "DTSTART:tomorrow"],
    ["UID:2", "DTSTART;TZID=Nowhere/Land:20270326T100000"],
    ["UID:2", "DTSTART:20270326T100000Z", "RRULE:FREQ=WEEKLY"],
  ]) {
    const { events, unreadable } = parseCalendar(calendar(good, bad), paris);
    assert.deepEqual([events.length, unreadable], [1, 1], bad.join(" "));
  }
});

test("properties of nested or neighbouring components are left alone", () => {
  const text = calendar([
    "UID:1",
    "SUMMARY:Right",
    "DTSTART:20270326T225900Z",
    "BEGIN:VALARM",
    "SUMMARY:Wrong",
    "END:VALARM",
  ]).replace(
    "BEGIN:VEVENT",
    "BEGIN:VTIMEZONE\r\nDTSTART:19700101T000000\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT",
  );
  const { events, unreadable } = parseCalendar(text, paris);
  assert.deepEqual([events[0]?.title, unreadable], ["Right", 0]);
});

test("tells an empty calendar from one that is cut or is something else", () => {
  assert.deepEqual(parseCalendar(calendar(), paris), {
    events: [],
    unreadable: 0,
  });

  const whole = calendar(["UID:1", "DTSTART:20270326T225900Z"]);
  const end = whole.trimEnd().length;
  for (let length = "BEGIN:VCALENDAR\r\n".length; length < end; length++) {
    assert.throws(
      () => parseCalendar(whole.slice(0, length), paris),
      (error) => error instanceof Problem && error.code === "truncated",
      `cut after ${length} characters`,
    );
  }
  for (const text of ["", "<!doctype html><p>BEGIN:VCALENDAR", "no export"]) {
    assert.throws(
      () => parseCalendar(text, paris),
      (error) => error instanceof Problem && error.code === "notCalendar",
    );
  }
});
