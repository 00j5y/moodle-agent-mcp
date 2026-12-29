/** Only changes how the character before them looks, as in some emojis. */
const VARIATIONS = /\p{Variation_Selector}/gu;
/** Invisible or blank, but Unicode does not count the last two as such. */
const INVISIBLE =
  /[^\P{C}\n]|\p{Z}|\p{Default_Ignorable_Code_Point}|[\u2800\u{1d159}]/gu;

/** Drops invisible characters, which can hide text from the user. */
export function visible(text: string): string {
  return text.replace(VARIATIONS, "").replace(INVISIBLE, " ");
}

/** For what must stay short, whoever wrote it. */
export function clean(text: string, maxLength: number): string {
  const characters = [...visible(text).trim()];
  return characters.length > maxLength
    ? `${characters.slice(0, maxLength).join("")}…`
    : characters.join("");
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
