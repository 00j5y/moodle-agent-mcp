import assert from "node:assert/strict";
import { test } from "node:test";
import { extractText } from "../src/documents.ts";
import { formatOf } from "../src/formats.ts";
import { MAX_LENGTH, PlainText } from "../src/plain-text.ts";
import {
  lockedPdf,
  openDocument,
  paragraph,
  pdf,
  powerPoint,
  word,
  zip,
} from "./fake-moodle/documents.ts";

async function pagesOf(...args: Parameters<typeof extractText>) {
  const extraction = await extractText(...args);
  assert.ok("pages" in extraction, JSON.stringify(extraction));
  return extraction.pages;
}

test("knows a file by its extension", () => {
  assert.equal(formatOf("Cours 1.PDF"), "pdf");
  assert.equal(formatOf("main.py"), "text");
  assert.equal(formatOf("archive.docx.zip"), null);
  assert.equal(formatOf("old.doc"), null);
  assert.equal(formatOf("Makefile"), null);
});

test("reads a PDF page by page", async () => {
  const file = pdf(["Chapitre 1\nLa mémoire (vive)", "", "Fin"]);
  assert.deepEqual(await extractText(file, "pdf"), {
    pages: ["Chapitre 1\nLa mémoire (vive)", "", "Fin"],
    numbered: true,
    total: 3,
    isCut: false,
  });
});

test("reads a Word document", async () => {
  const cell = (text: string) => `<w:tc>${paragraph(text)}</w:tc>`;
  const file = zip(
    word(
      [
        paragraph("Sujet"),
        "<w:p><w:r><w:t>Rendre</w:t><w:tab/><w:t>avant</w:t><w:br/><w:t>lundi</w:t><w:delText>mardi</w:delText><w:instrText>PAGE</w:instrText></w:r></w:p>",
        `<w:tbl><w:tr>${cell("Note")}${cell("Sur 20")}</w:tr></w:tbl>`,
        "<mc:AlternateContent><mc:Choice><w:txbxContent>",
        paragraph("Encadré &amp; co"),
        "</w:txbxContent></mc:Choice><mc:Fallback>",
        paragraph("Encadré &amp; co"),
        "</mc:Fallback></mc:AlternateContent>",
      ].join(""),
      {
        "word/footnotes.xml": `<w:footnotes>${paragraph("Note 1")}</w:footnotes>`,
      },
    ),
  );
  assert.deepEqual(await pagesOf(file, "word"), [
    "Sujet\nRendre avant\nlundi\nNote | Sur 20\nEncadré & co\nNote 1",
  ]);
});

test("reads slides in the order they are shown", async () => {
  const file = zip(powerPoint([["Un", "Bonjour"], ["Deux"], ["Trois"]]));
  assert.deepEqual(await extractText(file, "powerpoint"), {
    pages: ["Un\nBonjour", "Deux", "Trois"],
    numbered: true,
    total: 3,
    isCut: false,
  });
});

test("reads OpenDocument texts, sheets and slides", async () => {
  const text = openDocument(
    '<office:text><text:tracked-changes><text:p>Ancien</text:p></text:tracked-changes><text:h>Titre</text:h><text:p>Un<text:s text:c="2"/><text:span>deux</text:span><text:line-break/>trois</text:p></office:text>',
  );
  assert.deepEqual(await pagesOf(zip(text), "opendocument"), [
    "Titre\nUn  deux\ntrois",
  ]);
  const cell = (value: string) =>
    `<table:table-cell><text:p>${value}</text:p></table:table-cell>`;
  const sheet = openDocument(
    `<table:table><table:table-row>${cell("A")}${cell("B")}</table:table-row><table:table-row>${cell("1")}${cell("2")}</table:table-row></table:table>`,
  );
  assert.deepEqual(await pagesOf(zip(sheet), "opendocument"), ["A | B\n1 | 2"]);
  const slides = openDocument(
    "<draw:page><text:p>Un</text:p></draw:page><draw:page><text:p>Deux</text:p></draw:page>",
  );
  const read = await extractText(zip(slides), "opendocument");
  assert.deepEqual(read, {
    pages: ["Un", "Deux"],
    numbered: true,
    total: 2,
    isCut: false,
  });
});

test("reads the visible text of a web page", async () => {
  const page = `<title>Onglet</title><script>secret()</script>
    <h2>Sujet</h2><p>Lire   le <b>chapitre</b> 3<br>puis</p>
    <ul><li>un</li><li>deux</li></ul>
    <table><tr><th>A</th><td>B</td></tr></table>
    <img src="x" alt="Schéma"><span style="display: none">caché</span>
    <p hidden>caché</p><span class="accesshide">Fichier</span>
    <pre>a\n  b</pre>`;
  assert.deepEqual(await pagesOf(Buffer.from(page), "html"), [
    "## Sujet\n\nLire le chapitre 3\npuis\n\n- un\n- deux\n\nA | B\n\n[image: Schéma]\n\na\n  b",
  ]);
});

test("reads text files whatever their encoding", async () => {
  assert.deepEqual(await pagesOf(Buffer.from("été\n  ok"), "text"), [
    "été\n  ok",
  ]);
  assert.deepEqual(await pagesOf(Buffer.from("été", "latin1"), "text"), [
    "été",
  ]);
  // Saved by an old program on Windows: "l’œuvre – 3 € “cœur”…"
  const windows = Buffer.from(
    "l\x92\x9cuvre \x96 3 \x80 \x93c\x9cur\x94\x85",
    "latin1",
  );
  assert.deepEqual(await pagesOf(windows, "text"), ["l’œuvre – 3 € “cœur”…"]);
  assert.deepEqual(await pagesOf(windows, "html"), ["l’œuvre – 3 € “cœur”…"]);
  assert.deepEqual(await pagesOf(Buffer.from("\ufeffété", "utf16le"), "text"), [
    "été",
  ]);
});

test("says why a document has no text to give", async () => {
  const cases = [
    ["noText", pdf(["", ""]), "pdf"],
    ["noText", Buffer.from("  \n"), "text"],
    ["locked", lockedPdf(), "pdf"],
    ["locked", Buffer.from("d0cf11e0a1b11ae1ffff", "hex"), "word"],
    ["locked", zip(word(paragraph("Non")), { locked: true }), "word"],
    [
      "locked",
      zip(
        openDocument("", { "META-INF/manifest.xml": "<m:encryption-data/>" }),
      ),
      "opendocument",
    ],
    ["damaged", Buffer.from("%PDF-1.7 and nothing else"), "pdf"],
    ["damaged", Buffer.from("not a document"), "word"],
    ["damaged", zip(word(paragraph("Oui"))).subarray(40), "word"],
    ["damaged", zip({ "other.txt": "?" }), "powerpoint"],
  ] as const;
  const refusals = await Promise.all(
    cases.map(([, data, format]) => extractText(data, format)),
  );
  assert.deepEqual(
    refusals,
    cases.map(([refused]) => ({ refused })),
  );
});

test("keeps the start of a very long text", async () => {
  const extraction = await extractText(Buffer.alloc(3_000_000, "a "), "text");
  assert.ok("pages" in extraction);
  assert.equal(extraction.pages[0]?.length, 2_000_000);
  assert.equal(extraction.isCut, true);
});

test("nothing is added to a text that is full, not even around a cell", () => {
  // What hides the start of a secret looks for it at the very end.
  const text = new PlainText();
  text.add("x".repeat(MAX_LENGTH - 5));
  text.startCell();
  text.add("0a1b2c3d");
  text.startCell();
  text.add("4e5f6071");
  assert.match(text.toString(), /x \| 0a1b2c3d$/);
});
