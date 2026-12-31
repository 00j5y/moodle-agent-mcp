import { Parser } from "htmlparser2";
import { PlainText } from "./plain-text.ts";
import { Zip, ZipLocked } from "./zip.ts";

/** What the files of one document can fill once unpacked. */
const MAX_UNPACKED = 100_000_000;
/** The start of a Word or PowerPoint file locked by a password. */
const LOCKED = Buffer.from("d0cf11e0a1b11ae1", "hex");

export function openOffice(data: Buffer): Zip {
  if (data.subarray(0, LOCKED.length).equals(LOCKED)) throw new ZipLocked();
  return new Zip(data, MAX_UNPACKED);
}

export function readWord(zip: Zip): string {
  const main = mainPart(zip);
  const text = new PlainText();
  addOfficeText(text, part(zip, main));
  const notes = zip.read(`${folderOf(main)}footnotes.xml`);
  if (notes) addOfficeText(text, notes);
  return `${text}`;
}

/** One text for each slide, in the order they are shown. */
export function readPowerPoint(zip: Zip): string[] {
  const main = mainPart(zip);
  const targets = relations(zip, main);
  const slides: string[] = [];
  scan(part(zip, main), (name, attributes) => {
    const slide = name === "sldId" && targets.get(attributes["r:id"] ?? "");
    if (slide) slides.push(slide.target);
  });
  return slides.map((slide) => {
    const text = new PlainText();
    addOfficeText(text, part(zip, slide));
    return `${text}`;
  });
}

/** Text, spreadsheet or slides: one text for each slide. */
export function readOpenDocument(zip: Zip): {
  pages: string[];
  numbered: boolean;
} {
  const manifest = zip.read("META-INF/manifest.xml");
  if (manifest?.includes("encryption-data")) throw new ZipLocked();
  let text = new PlainText();
  const slides: PlainText[] = [];
  let skipped = 0;
  let paragraphs = 0;
  let cells = 0;
  const isSkipped = (name: string) =>
    ["annotation", "tracked-changes", "notes"].includes(name);
  scan(
    part(zip, "content.xml"),
    (name, attributes, prefix) => {
      if (isSkipped(name)) skipped += 1;
      if (skipped > 0) return;
      if (prefix === "draw" && name === "page") {
        text = new PlainText();
        slides.push(text);
      }
      if (prefix === "table" && name === "table-cell") {
        cells += 1;
        text.startCell();
      }
      if (prefix !== "text") return;
      if (name === "p" || name === "h") paragraphs += 1;
      if (name === "tab") text.add(" ");
      if (name === "s") {
        text.add(" ".repeat(Math.min(Number(attributes["text:c"] ?? 1), 80)));
      }
      if (name === "line-break") text.endLine();
    },
    (content) => {
      if (skipped === 0 && paragraphs > 0) text.addWords(content);
    },
    (name, prefix) => {
      if (isSkipped(name)) skipped -= 1;
      else if (skipped > 0) return;
      else if (prefix === "text" && (name === "p" || name === "h")) {
        paragraphs -= 1;
        if (cells > 0) text.add(" ");
        else text.endLine();
      } else if (prefix === "table" && name === "table-cell") cells -= 1;
      else if (prefix === "table" && name === "table-row") text.endLine();
    },
  );
  return slides.length > 0
    ? { pages: slides.map(String), numbered: true }
    : { pages: [`${text}`], numbered: false };
}

/** Word and PowerPoint name paragraphs, tables and texts the same way. */
function addOfficeText(text: PlainText, xml: Buffer): void {
  let skipped = 0;
  let texts = 0;
  let cells = 0;
  // The second copy of a text box, and a text moved elsewhere.
  const isSkipped = (name: string) =>
    name === "Fallback" || name === "moveFrom";
  scan(
    xml,
    (name) => {
      if (isSkipped(name)) skipped += 1;
      if (skipped > 0) return;
      if (name === "t") texts += 1;
      if (name === "tab") text.add(" ");
      if (name === "br" || name === "cr") text.endLine();
      if (name === "tc") {
        cells += 1;
        text.startCell();
      }
    },
    (content) => {
      if (skipped === 0 && texts > 0) text.add(content);
    },
    (name) => {
      if (isSkipped(name)) skipped -= 1;
      else if (skipped > 0) return;
      else if (name === "t") texts -= 1;
      else if (name === "tc") cells -= 1;
      else if (name === "tr") text.endLine();
      else if (name === "p" && cells > 0) text.add(" ");
      else if (name === "p") text.endLine();
    },
  );
}

function mainPart(zip: Zip): string {
  const main = [...relations(zip, "").values()].find(({ type }) =>
    type.endsWith("/officeDocument"),
  );
  if (!main) throw new Error("not an Office document");
  return main.target;
}

/** The other files that this one uses, by their id in it. */
function relations(
  zip: Zip,
  from: string,
): Map<string, { type: string; target: string }> {
  const found = new Map<string, { type: string; target: string }>();
  const folder = folderOf(from);
  const name = `${folder}_rels/${from.slice(folder.length)}.rels`;
  scan(part(zip, name), (tag, { Id = "", Type = "", Target = "" }) => {
    if (tag !== "Relationship") return;
    // Only names in the archive: nothing is ever opened outside of it.
    const { pathname } = new URL(Target, `zip://archive/${folder}`);
    found.set(Id, { type: Type, target: decodeURI(pathname).slice(1) });
  });
  return found;
}

function folderOf(name: string): string {
  return name.slice(0, name.lastIndexOf("/") + 1);
}

function part(zip: Zip, name: string): Buffer {
  const content = zip.read(name);
  if (!content) throw new Error("a part is missing");
  return content;
}

function scan(
  xml: Buffer,
  open: (
    name: string,
    attributes: Record<string, string>,
    prefix: string,
  ) => void,
  text: (content: string) => void = () => {},
  close: (name: string, prefix: string) => void = () => {},
): void {
  const split = (name: string) => {
    const [first = "", second] = name.split(":", 2);
    return second === undefined ? ["", first] : [first, second];
  };
  const parser = new Parser(
    {
      onopentag: (tag, attributes) => {
        const [prefix = "", name = ""] = split(tag);
        open(name, attributes, prefix);
      },
      ontext: text,
      onclosetag: (tag) => {
        const [prefix = "", name = ""] = split(tag);
        close(name, prefix);
      },
    },
    { xmlMode: true },
  );
  parser.end(xml.toString());
}
