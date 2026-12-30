import { test } from "node:test";
import { onLinux } from "./autostart-home.ts";
import { leavesTheOtherAlone } from "./two-installations.ts";

test(
  "an installation whose place was taken leaves the other one alone",
  onLinux,
  () => leavesTheOtherAlone(true),
);
