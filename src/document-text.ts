import type { Format } from "./formats.ts";
import { htmlToText, parseHtml } from "./html.ts";
import {
  openOffice,
  readOpenDocument,
  readPowerPoint,
  readWord,
} from "./office.ts";
import { decode, MAX_LENGTH, PlainText } from "./plain-text.ts";
import { ZipLocked, ZipTooHeavy } from "./zip.ts";

// Runs apart from the connector: see `extraction.ts`.

/** What was read by then is given, rather than nothing. */
const ENOUGH_MS = 12_000;
const MAX_PAGES = 2000;

export interface Extracted {
  /** One text for each page or slide. A single one when there are none. */
  pages: string[];
  numbered: boolean;
  /** How many pages the document has. More than `pages` when cut. */
  total: number;
  isCut: boolean;
}

/** Why a document has no text to give. */
export type Refusal = "noText" | "locked" | "damaged" | "tooHeavy";

export type Extraction = Extracted | { refused: Refusal };

export async function extract(
  format: Format,
  file: Buffer,
): Promise<Extraction> {
  try {
    const extracted = await read(format, file);
    return extracted.pages.some((page) => page.trim())
      ? extracted
      : { refused: "noText" };
  } catch (error) {
    if (error instanceof ZipLocked) return { refused: "locked" };
    if (error instanceof ZipTooHeavy) return { refused: "tooHeavy" };
    const isLocked = (error as Error).name === "PasswordException";
    return { refused: isLocked ? "locked" : "damaged" };
  }
}

async function read(format: Format, file: Buffer): Promise<Extracted> {
  switch (format) {
    case "pdf":
      return readPdf(file);
    case "word":
      return whole(readWord(openOffice(file)));
    case "powerpoint":
      return paged(readPowerPoint(openOffice(file)));
    case "opendocument": {
      const { pages, numbered } = readOpenDocument(openOffice(file));
      return numbered ? paged(pages) : whole(pages.join("\n"));
    }
    case "html":
      return whole(htmlToText(parseHtml(decode(file))));
    case "text":
      return whole(decode(file));
  }
}

async function readPdf(file: Buffer): Promise<Extracted> {
  const started = Date.now();
  // By far the slowest to load, and only for these.
  const { getDocumentProxy } = await import("unpdf");
  const document = await getDocumentProxy(new Uint8Array(file), {
    verbosity: 0,
  });
  const total = document.numPages;
  const pages: string[] = [];
  const isEnough = () =>
    pages.length >= MAX_PAGES || Date.now() - started > ENOUGH_MS;
  while (pages.length < total && !isEnough()) {
    const page = await document.getPage(pages.length + 1);
    const { items } = await page.getTextContent();
    const text = new PlainText();
    for (const item of items) {
      if (!("str" in item)) continue;
      text.add(item.str);
      if (item.hasEOL) text.endLine();
    }
    pages.push(`${text}`);
    page.cleanup();
  }
  return limited({ pages, numbered: true, total, isCut: pages.length < total });
}

function whole(text: string): Extracted {
  return limited({ pages: [text], numbered: false, total: 1, isCut: false });
}

function paged(pages: string[]): Extracted {
  const total = pages.length;
  return limited({ pages, numbered: true, total, isCut: false });
}

/** The first pages, up to what is reasonable to keep in memory. */
function limited(extracted: Extracted): Extracted {
  let left = MAX_LENGTH;
  const pages: string[] = [];
  for (const page of extracted.pages) {
    if (left <= 0) break;
    pages.push(page.slice(0, left));
    left -= page.length;
  }
  return { ...extracted, pages, isCut: extracted.isCut || left < 0 };
}
