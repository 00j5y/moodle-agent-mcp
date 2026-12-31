/** Only changes how the character before them looks, as in some emojis. */
const VARIATIONS = /\p{Variation_Selector}/gu;
/** Invisible or blank, but Unicode does not count the last two as such. */
const INVISIBLE =
  "[^\\P{C}\\n]|[^\\P{Z} ]|\\p{Default_Ignorable_Code_Point}|[\\u2800\\u{1d159}]";
/** Many at a time: one by one, a long text would keep the server busy. */
const BLANKS = new RegExp(`(?:${INVISIBLE})(?:${INVISIBLE}| ){0,999}`, "gu");

/** Drops invisible characters, which can hide text from the user. */
export function visible(text: string): string {
  return text.replace(VARIATIONS, "").replace(BLANKS, blank);
}

function blank(characters: string): string {
  return " ".repeat([...characters].length);
}

/** A few letters in common prove nothing. */
const MIN_START = 8;

/** Takes a secret out of a text, even when the text was cut in its middle. */
export function withoutSecret(text: string, secret: string): string {
  const hidden = text.replaceAll(secret, "…");
  for (let length = secret.length - 1; length >= MIN_START; length -= 1) {
    if (hidden.endsWith(secret.slice(0, length))) {
      return `${hidden.slice(0, -length)}…`;
    }
  }
  return hidden;
}

/** Much more than what is ever shown. */
const LONG = 50_000;

/**
 * For what must stay short, whoever wrote it. What `hide` takes out goes
 * before the text is cut: half a secret would not be recognized any more.
 */
export function clean(
  text: string,
  maxLength: number,
  hide = (text: string) => text,
): string {
  // The start of a very long text is enough, unless too little of it is seen.
  if (text.length > LONG) {
    const start = clean(text.slice(0, LONG), maxLength, hide);
    if (isCut(start, maxLength)) return start;
  }
  const shown = hide(visible(text).trim());
  // A character takes two places at most.
  const characters = [...shown.slice(0, 2 * maxLength + 2)];
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength).join("")}…`
    : shown;
}

/** Whether what `clean` gave was cut: its "…" is one too many. */
export function isCut(shown: string, maxLength: number): boolean {
  return [...shown].length > maxLength;
}

/** For a message: a title with lines of its own could look like the rest. */
export function cleanLine(text: string, maxLength: number): string {
  return clean(text.replace(/\s+/g, " "), maxLength);
}

/** For a long text: its lines are kept, but not large gaps between them. */
export function cleanLines(text: string): string {
  return visible(text.replace(/\r\n?/g, "\n"))
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .trimEnd();
}
