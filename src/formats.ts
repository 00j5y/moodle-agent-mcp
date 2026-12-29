/** The kinds of files that can be read, by their extension. */
const FORMATS = {
  pdf: "pdf",
  word: "docx docm dotx",
  powerpoint: "pptx pptm ppsx potx",
  opendocument: "odt odp ods ott otp",
  html: "html htm xhtml",
  text: "txt text md markdown csv tsv log tex bib json yaml yml xml ini conf cfg sql py ipynb r m java kt c h cpp hpp cc cs js mjs ts css php rb go rs sh bat ps1 pl lua hs ml scala swift asm s vhd vhdl v pseudo algo",
} as const;

export type Format = keyof typeof FORMATS;

const byExtension = new Map(
  Object.entries(FORMATS).flatMap(([format, extensions]) =>
    extensions
      .split(" ")
      .map((extension) => [extension, format as Format] as const),
  ),
);

/** Null for a file that cannot be read here. */
export function formatOf(fileName: string): Format | null {
  const extension = /\.([^.]+)$/.exec(fileName)?.[1] ?? "";
  return byExtension.get(extension.toLowerCase()) ?? null;
}
