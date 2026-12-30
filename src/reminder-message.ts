/**
 * A message in pieces, so that each destination can write it in its own
 * format. All of it is clean, but titles and courses were written on Moodle:
 * they must stay a text wherever they go.
 */
export interface Message {
  title: string;
  items: MessageItem[];
  /** What to know about these dates, such as their age. */
  notes: string[];
}

export interface MessageItem {
  title: string;
  course: string;
  /** Why it is told, and how soon it is. */
  about: string;
  when: string;
  /** The date it had, already introduced. Empty when it did not move. */
  before: string;
  /** Empty when there is no doubt about this date. */
  doubt: string;
}

export function asText({ title, items, notes }: Message): string {
  const blocks = items.map((item) =>
    [
      [item.title, item.course].filter(Boolean).map(quote).join(" · "),
      `${item.about} · ${item.when}`,
      item.before,
      item.doubt,
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return [title, ...blocks, ...notes].join("\n\n");
}

/** What is inside cannot close the quotes, and pass for our own words. */
function quote(text: string): string {
  return `“${text.replace(/["“”„‟«»]/g, "'")}”`;
}
