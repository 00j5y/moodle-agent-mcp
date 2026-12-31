import assert from "node:assert/strict";
import { test } from "node:test";
import { addressOf, fileAt, filesAt } from "../src/moodle-file.ts";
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
    // Nothing here leads elsewhere, even decoded again.
    ["folder", "/7/mod_folder/content/0/100%25.pdf", "100%.pdf"],
    ["folder", "/7/mod_folder/content/0/50%2525%20off.pdf", "50%25 off.pdf"],
    ["folder", "/7/mod_folder/content/0/%25252525.pdf", "%252525.pdf"],
    ["folder", "/7/mod_folder/content/0/v1..v2/a...b.pdf", "v1..v2/a...b.pdf"],
    ["folder", "/7/mod_folder/content/0/..a/b../...", "..a/b../..."],
    ["folder", "/7/mod_folder/content/0/a%252eb%25zz.pdf", "a%2eb%zz.pdf"],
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
    `${files}${path}/%252e%252e/a.pdf`,
    `${files}${path}/..%25252fa.pdf`,
    `${files}?file=${path}/%252e%252e/a.pdf`,
    `${files}?file=${path}/../../a.pdf`,
    `${files}?file=${path}//a.pdf`,
    `${files}/x/mod_resource/content/3/a.pdf`,
    `${files}${path}/${"a".repeat(1001)}`,
    `${files}${path}/`,
    files,
    "not an address",
  ]) {
    assert.equal(fileAt(site, "resource", address), null, address);
  }
});

test("tells a file with a refused name from what is not a file to read", () => {
  const folder = "/7/mod_folder/content/0";
  const found = (type: string, ...paths: string[]) => {
    const all = paths.map((path) => files + path);
    const { files: known, hasRefusedFile } = filesAt(site, type, all);
    return [known.map(({ name }) => name).join(), hasRefusedFile];
  };
  assert.deepEqual(found("folder"), ["", false]);
  const twice = [`${folder}/a.txt`, `${folder}/a.txt?forcedownload=1`];
  assert.deepEqual(found("folder", ...twice), ["a.txt", false]);
  for (const name of [
    "a%252Fb.txt",
    "a%255Cb.txt",
    "%252e",
    "%E0%A4%A",
    "a".repeat(1001),
  ]) {
    const paths = [`${folder}/${name}`, ...twice];
    assert.deepEqual(found("folder", ...paths), ["a.txt", true], name);
  }
  const inQuery = `?file=${encodeURIComponent(`${folder}/a%2Fb.txt`)}`;
  assert.deepEqual(found("folder", inQuery), ["", true]);
  for (const other of [
    `${folder}/`,
    "/7/mod_forum/attachment/1/a%252Fb.txt",
    "/7/mod_page/content/0/a%252Fb.txt",
    "/x/mod_folder/content/0/a%252Fb.txt",
  ]) {
    assert.deepEqual(found("folder", other), ["", false], other);
  }
  // A document is its first file: another one is never read in its place.
  const document = "/7/mod_resource/content/3";
  const second = `${document}/b.txt`;
  assert.deepEqual(found("resource", `${document}/a%252F.txt`, second), [
    "",
    true,
  ]);
  assert.deepEqual(found("resource", `${document}/a.txt`, second), [
    "a.txt",
    false,
  ]);
});

const FORGED = [
  "/../login/logout.php?sesskey=abc",
  "/../login/logout.php",
  "/7/mod_resource/content/3/../../../../../login/logout.php",
  "/7/mod_resource/content/3/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/my/a.pdf",
  // Encoded again: a server on the way could decode it more than once.
  "/7/mod_resource/content/3/%252e%252e/%252e%252e/login/logout.php",
  "/7/mod_resource/content/3/%252E%252E/a.pdf",
  "/7/mod_resource/content/3/.%252e/a.pdf",
  "/7/mod_resource/content/3/%252e/a.pdf",
  "/7/mod_resource/content/3/..%252f..%252flogin/logout.php",
  "/7/mod_resource/content/3/..%255c..%255ca.pdf",
  "/7/mod_resource/content/3/a.pdf%2500",
  "/7/mod_resource/content/3/%25252e%25252e/a.pdf",
  "/7/mod_resource/content/3/..%2525252525252fa.pdf",
  "/7/mod_resource/content/3/%2525%2532%2565%2525%2532%2565/a.pdf",
  `/7/mod_resource/content/3/%${"25".repeat(400)}2e./a.pdf`,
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
