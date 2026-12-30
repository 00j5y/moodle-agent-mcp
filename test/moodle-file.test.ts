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
    [
      "page",
      "/7/mod_page/content/0/%25%20%5B1%5D%20%26%20l'%C3%A9t%C3%A9%2B~%3F%23(2)!.pdf",
      "% [1] & l'été+~?#(2)!.pdf",
    ],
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

const FORGED = [
  "/../login/logout.php?sesskey=abc",
  "/../login/logout.php",
  "/7/mod_resource/content/3/../../../../../login/logout.php",
  "/7/mod_resource/content/3/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/my/a.pdf",
  "/../webservice/rest/server.php?wsfunction=core_user_update_users",
  "/../../pluginfile.php/7/mod_resource/content/3/a.pdf",
  "/7/assignsubmission_file/submission_files/1/a.pdf",
  "/7/mod_resource/content/3/a.pdf?token=abc",
  "/7/mod_resource/content/3/a.pdf#b",
  "/7/mod_resource/content/3/%E0%A4%A",
  "@moodle.example.com/7/mod_resource/content/3/a.pdf",
  "",
];

test("an address is never written from a path that leads elsewhere", () => {
  for (const path of FORGED) {
    for (const isInQuery of [false, true]) {
      for (const token of [undefined, "abc"]) {
        assert.throws(
          () => addressOf(site, { name: "a.pdf", path, isInQuery }, token),
          { code: "pageUnknown" },
          `${path} ${isInQuery}`,
        );
      }
    }
  }
});
