import assert from "node:assert/strict";
import { test } from "node:test";
import { extractText } from "../src/documents.ts";
import { paragraph, pdf, pdfOf, word, zip } from "./fake-moodle/documents.ts";

test("stops at a document that fills the memory", async () => {
  const bomb = zip(word(paragraph("0".repeat(150_000_000))));
  assert.ok(bomb.length < 1_000_000);
  assert.deepEqual(await extractText(bomb, "word"), { refused: "tooHeavy" });
  const heavy = pdfOf([Buffer.alloc(900_000_000, "BT (a) Tj ET\n")]);
  const started = performance.now();
  assert.deepEqual(await extractText(heavy, "pdf", 90_000), {
    refused: "tooHeavy",
  });
  // By its memory, even on a busy computer: its time is not over.
  assert.ok(performance.now() - started < 80_000);
});

test("stops at a document that takes too long, then goes on", async () => {
  const slow = pdfOf([Buffer.alloc(60_000_000, "BT /F1 1 Tf (a) Tj ET\n")]);
  const started = performance.now();
  assert.deepEqual(await extractText(slow, "pdf", 1500), {
    refused: "tooHeavy",
  });
  assert.ok(performance.now() - started < 7000);
  assert.deepEqual(await extractText(pdf(["Suite"]), "pdf"), {
    pages: ["Suite"],
    numbered: true,
    total: 1,
    isCut: false,
  });
});
