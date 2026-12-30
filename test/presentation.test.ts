import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnownEvent } from "../src/changes.ts";
import { messagesFor } from "../src/messages.ts";
import { Presentation } from "../src/presentation.ts";
import type { CalendarState } from "../src/store.ts";
import { TimeZone } from "../src/timezone.ts";

const NOW = Date.parse("2027-03-20T12:00:00Z");
const paris = new TimeZone("Europe/Paris");
const state: CalendarState = {
  attemptedAt: NOW,
  running: false,
  firstReadAt: NOW,
  readAt: NOW,
  unreadable: 0,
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
  const present = new Presentation(messagesFor("en"), paris, now);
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
