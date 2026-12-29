import { buffer } from "node:stream/consumers";
import {
  isMainThread,
  parentPort,
  Worker,
  workerData,
} from "node:worker_threads";
import { getDocumentProxy } from "unpdf";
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

// Runs alone, in its own process: whatever a document does to it, the
// connector goes on. Started by `documents.ts`, which also limits its time.

/** A document that needs more memory than this is not read. */
const MAX_MEMORY = 700_000_000;
const MAX_HEAP_MB = 400;
const WATCH_EVERY_MS = 25;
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

interface Task {
  format: Format;
  data: Uint8Array;
}

if (isMainThread) await watch();
else parentPort?.postMessage(await extract(workerData as Task));

/** Reads in another thread: this one stays free to stop it. */
async function watch(): Promise<void> {
  const answer = (extraction: Extraction) => {
    process.stdout.write(JSON.stringify(extraction), () => process.exit());
  };
  setInterval(() => {
    if (process.memoryUsage.rss() > MAX_MEMORY) answer({ refused: "tooHeavy" });
  }, WATCH_EVERY_MS);
  const task: Task = {
    format: process.argv[2] as Format,
    data: await buffer(process.stdin),
  };
  const worker = new Worker(new URL(import.meta.url), {
    workerData: task,
    resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
    // What the libraries print must not mix with the answer.
    stdout: true,
    stderr: true,
  });
  worker.on("message", answer);
  worker.on("error", (error: NodeJS.ErrnoException) => {
    const isFull = error.code === "ERR_WORKER_OUT_OF_MEMORY";
    answer({ refused: isFull ? "tooHeavy" : "damaged" });
  });
}

async function extract({ format, data }: Task): Promise<Extraction> {
  const file = Buffer.from(data.buffer, data.byteOffset, data.length);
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
