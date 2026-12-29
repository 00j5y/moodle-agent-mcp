import assert from "node:assert/strict";
import { test } from "node:test";
import { addressOf, fileAt } from "../src/moodle-file.ts";
import { MoodleSite } from "../src/site.ts";

const site = new MoodleSite("https://moodle.example.org/moodle");
const files = `${site.url}/pluginfile.php`;

test("knows the files that teachers give", () => {
  const known: [string, string, string][] = [
    [
      "resource",
      "/7/mod_resource/content/3/plan%20du%20cours.pdf",
      "plan du cours.pdf",
    ],
    ["folder", "/7/mod_folder/content/0/Semaine%201/a.txt", "Semaine 1/a.txt"],
    ["assign", "/7/mod_assign/introattachment/0/a.txt", "a.txt"],
  ];
  for (const [type, path, name] of known) {
    const file = fileAt(site, type, `${files}${path}?forcedownload=1`);
    assert.equal(file?.name, name);
    assert.equal(addressOf(site, file).href, files + path);
    const inQuery = fileAt(
      site,
      type,
      `${files}?file=${encodeURIComponent(decodeURIComponent(path))}`,
    );
    assert.equal(inQuery?.name, name);
    const url = addressOf(site, inQuery);
    assert.equal(url.pathname, "/moodle/pluginfile.php");
    assert.equal(url.searchParams.get("file"), decodeURIComponent(path));
  }
});

test("refuses any other address", () => {
  const path = "/7/mod_resource/content/3";
  for (const address of [
    // Another site, or another part of this one.
    `https://moodle.example.com/moodle/pluginfile.php${path}/a.pdf`,
    `http://moodle.example.org/moodle/pluginfile.php${path}/a.pdf`,
    `https://moodle.example.org/other1/pluginfile.php${path}/a.pdf`,
    `https://moodle.example.org:8443/moodle/pluginfile.php${path}/a.pdf`,
    `${site.url}/login/logout.php${path}/a.pdf`,
    `${site.url}/draftfile.php${path}/a.pdf`,
    // What students hand in, or say to each other.
    `${files}/7/assignsubmission_file/submission_files/1/a.pdf`,
    `${files}/7/assignfeedback_file/feedback_files/1/a.pdf`,
    `${files}/7/mod_forum/attachment/1/a.pdf`,
    `${files}/7/user/private/a.pdf`,
    // The files of another type of item.
    `${files}/7/mod_folder/content/3/a.pdf`,
    // Paths that lead somewhere else.
    `${files}${path}/%2e%2e%2f%2e%2e%2fa.pdf`,
    `${files}${path}/a%2Fb.pdf`,
    `${files}${path}/a%5Cb.pdf`,
    `${files}${path}/a%00.pdf`,
    `${files}${path}/%E0%A4%A`,
    `${files}?file=${path}/../../a.pdf`,
    `${files}?file=${path}//a.pdf`,
    `${files}/x/mod_resource/content/3/a.pdf`,
    `${files}${path}/`,
    files,
    "not an address",
  ]) {
    assert.equal(fileAt(site, "resource", address), null, address);
  }
});
