import { subscribe } from "node:diagnostics_channel";
import { appendFileSync } from "node:fs";
import { CLOSINGS } from "../src/browser.ts";

/**
 * Loaded with a command: writes how its browser went away in the file of the
 * trial, that has no other way to know.
 */
const { FAKE_CLOSINGS } = process.env;
if (FAKE_CLOSINGS) {
  subscribe(CLOSINGS, (closing) => {
    appendFileSync(FAKE_CLOSINGS, `${JSON.stringify(closing)}\n`);
  });
}
