import assert from "node:assert/strict";
import { test } from "node:test";
import type { Section } from "../src/course-model.ts";
import type { Courses } from "../src/courses.ts";
import type { Home } from "./agent.ts";
import {
  agent,
  coursesOf,
  elsewhereUrl,
  fails,
  homes,
  moodle,
  sent,
  WAYS,
} from "./courses.ts";

const brief = ({ number, name, parent, items }: Section) => ({
  number,
  name,
  parent,
  items: items.map(({ id, type, name }) => `${id} ${type} ${name}`),
});

for (const way of WAYS) {
  test(`${way}: lists the courses, and tells an empty list from a failure`, async () => {
    const { courses } = await agent(way);
    const { answer, site } = await courses.list();
    assert.equal(site.url, moodle.url);
    assert.deepEqual(
      answer.map(({ id, name }) => [id, name]),
      [
        [2, "Astronomie imaginaire"],
        [3, "Réseaux & protocoles <fictifs>"],
      ],
    );
    const first = moodle.courses[0];
    assert.equal(
      answer[0]?.end,
      way === "key" ? first?.end?.getTime() : null,
      "only the key tells when a course ends",
    );

    moodle.courses.length = 0;
    const later = await agent(way);
    assert.deepEqual((await later.courses.list()).answer, []);

    const body = "<h1>New look</h1><a href='/moodle/login/logout.php'>Out</a>";
    moodle.addFault({ path: "/moodle/", status: 200, body });
    const other = await agent();
    void other;
    const last = coursesOf(homes[1] as Home, later.connections);
    await fails(last.list(), way === "key" ? "notMoodle" : "pageUnknown");
  });

  test(`${way}: shows the sections of a course and their items, in order`, async () => {
    const { courses } = await agent(way);
    const { answer } = await courses.content(2);
    assert.deepEqual(answer.map(brief), [
      {
        number: 0,
        name: "Généralités",
        parent: null,
        items: ["14 label Bienvenue", "11 resource Énoncé TP1"],
      },
      {
        number: 1,
        name: "Semaine 1 : planètes & comètes",
        parent: null,
        items: [
          "12 resource Plan du cours",
          "15 page Repères",
          "16 folder Documents de la semaine",
          "13 assign TP1 : carte du ciel",
          "17 quiz Test 1",
          "18 forum Questions",
        ],
      },
      {
        number: 2,
        name: "Semaine 2",
        parent: null,
        items: ["19 resource Corrigé du TP1"],
      },
    ]);
    const [general, , last] = answer;
    assert.equal(general?.summary, "Le ciel inventé, semaine après semaine.");
    assert.equal(general.items[0]?.text, "Apporter une carte du ciel.");
    assert.equal(last?.items[0]?.isOpen, false);
    assert.equal(last.items[0]?.restriction, "Not available until tomorrow");

    const inside = await courses.content(3);
    assert.deepEqual(inside.answer.map(brief), [
      {
        number: 0,
        name: "Général",
        parent: null,
        items: ["21 resource Adressage"],
      },
      { number: 1, name: "Chapitre 1", parent: null, items: [] },
      {
        number: 2,
        name: "Partie A",
        parent: 1,
        items: ["22 page Les ports"],
      },
    ]);
    assert.ok(!sent().some((path) => path.includes("/mod/")), "opens nothing");
  });

  test(`${way}: a course that is closed or unknown is not called empty`, async () => {
    const { courses } = await agent(way);
    const [first, second] = moodle.courses;
    assert.ok(first && second);
    first.access = "hidden";
    second.access = "not enrolled";
    for (const id of [2, 3, 999])
      await fails(courses.content(id), "notAllowed");
  });

  test(`${way}: reads each type of item`, async () => {
    const { courses } = await agent(way);
    const read = async (...args: Parameters<Courses["read"]>) =>
      (await courses.read(...args)).answer;

    const text = await read(2, 11);
    assert.deepEqual(text.document?.pages, [
      "Dessiner la carte d'une étoile inventée.\n",
    ]);
    const pdf = await read(2, 12);
    assert.equal(pdf.file?.name, "plan-du-cours.pdf");
    assert.deepEqual(pdf.document?.pages, [
      "Plan du cours : planètes inventées",
      "Séance 2 : comètes",
    ]);
    const page = await read(2, 15);
    assert.match(
      page.opened?.text ?? "",
      /^### À savoir\n\nUne année dure 400 jours\./,
    );
    const label = await read(2, 14);
    assert.equal(label.opened?.text, "Apporter une carte du ciel.");

    const folder = await read(2, 16);
    const names = folder.opened?.files.map(({ name }) => name);
    assert.deepEqual(names, ["Fiches/comètes.docx", "mesures.csv"]);
    assert.equal(folder.document, null, "no file is opened unless asked");
    const inside = await read(2, 16, "Fiches/comètes.docx");
    assert.deepEqual(inside.document?.pages, ["Une comète a une queue."]);
    assert.equal((await read(2, 16, "../autre.txt")).unread, "noSuchFile");

    const assignment = await read(2, 13);
    assert.match(
      assignment.opened?.text ?? "",
      /^Rendre un seul fichier, au format PDF\./,
    );
    assert.equal(assignment.opened?.dates.length, 2);
    assert.doesNotMatch(JSON.stringify(assignment), /PRIVATE/);
    const joined = await read(2, 13, "modèle.txt");
    assert.deepEqual(joined.document?.pages, ["Nom de l'étoile :\n"]);
  });

  test(`${way}: does not open what it must not`, async () => {
    const plain = { type: "resource", name: "Un document" };
    const [section] = moodle.courses[0]?.sections ?? [];
    section?.items.push(
      {
        ...plain,
        id: 31,
        files: [
          {
            name: "ailleurs.pdf",
            type: "",
            body: "",
            leadsTo: `${elsewhereUrl}/a.pdf`,
          },
        ],
      },
      {
        ...plain,
        id: 32,
        files: [{ name: "film.mp4", type: "video/mp4", body: "?" }],
      },
      {
        ...plain,
        id: 33,
        files: [
          {
            name: "piege.pdf",
            type: "",
            body: "",
            leadsTo: `${moodle.url}/mod/assign/view.php?id=13&action=submit&sesskey=x`,
          },
        ],
      },
      {
        ...plain,
        id: 34,
        files: [
          {
            name: "ferme.pdf",
            type: "",
            body: "",
            leadsTo: `${moodle.url}/login/index.php`,
          },
        ],
      },
    );
    const { courses } = await agent(way);
    const unread = async (id: number) =>
      (await courses.read(2, id)).answer.unread;
    await courses.content(2);
    const before = sent().length;
    for (const id of [17, 18]) assert.equal(await unread(id), "notRead");
    assert.equal(await unread(19), "restricted");
    await fails(courses.read(2, 999), "unknownItem");
    await fails(courses.read(2, 21), "unknownItem");
    assert.equal(sent().length, before, "refused without asking Moodle");

    assert.equal(await unread(31), "external");
    assert.equal(await unread(33), "redirected");
    assert.equal(await unread(34), "redirected");
    assert.ok(!moodle.requests.some(({ path }) => path.includes("assign")));
    assert.equal(await unread(32), "unsupported");
    assert.ok(!sent().some((path) => path.endsWith("film.mp4")));
  });

  test(`${way}: says when the name of a file keeps it from being shown`, async () => {
    const text = (name: string) => ({ name, type: "text/plain", body: "?" });
    const refused = ["a%2Fb.txt", "a%5Cb.txt", "%2e"].map(text);
    const known = text("50%25.txt");
    const [section] = moodle.courses[0]?.sections ?? [];
    section?.items.push(
      { id: 41, type: "folder", name: "Noms", files: [...refused, known] },
      { id: 42, type: "folder", name: "Refus", files: refused },
      ...refused.map((file, index) => ({
        id: 43 + index,
        type: "resource",
        name: "Un document",
        files: [file],
      })),
      { id: 46, type: "assign", name: "Devoir", html: "Ici", files: refused },
      { id: 47, type: "folder", name: "Vide", files: [] },
      { id: 48, type: "folder", name: "Entier", files: [known] },
    );
    const { courses } = await agent(way);
    const seen = async (id: number) => {
      const { opened, file, unread } = (await courses.read(2, id)).answer;
      assert.deepEqual([file, unread], [null, null]);
      const names = opened?.files.map(({ name }) => name).join();
      return [names, opened?.hasRefusedFile];
    };
    assert.deepEqual(await seen(41), ["50%25.txt", true]);
    for (const id of [42, 43, 44, 45, 46]) {
      assert.deepEqual(await seen(id), ["", true], `${id}`);
    }
    assert.deepEqual(await seen(47), ["", false]);
    assert.deepEqual(await seen(48), ["50%25.txt", false]);
    const { answer } = await courses.read(2, 41, "a%2Fb.txt");
    assert.equal(answer.unread, "noSuchFile");
    assert.equal(answer.opened?.hasRefusedFile, true);
    assert.ok(!sent().some((path) => /a%252Fb|a%255Cb|%252e/i.test(path)));
  });

  test(`${way}: reads the files of a site that puts their path in the query`, async () => {
    moodle.filesInQuery = true;
    const { courses } = await agent(way);
    const { answer } = await courses.read(2, 16, "Fiches/comètes.docx");
    assert.deepEqual(answer.document?.pages, ["Une comète a une queue."]);
    assert.ok(sent().at(-1)?.endsWith("/pluginfile.php"));
  });

  test(`${way}: a question asked again does not read Moodle again`, async () => {
    const { courses } = await agent(way);
    const ask = () =>
      Promise.all([
        courses.list(),
        courses.list(),
        courses.content(2),
        courses.read(2, 11),
        courses.read(2, 11),
      ]);
    await ask();
    const { length } = sent();
    assert.equal(new Set(sent()).size, way === "key" ? 2 : 4);
    await ask();
    assert.equal(sent().length, length);
  });

  test(`${way}: an outage is not a refusal, and is not remembered`, async () => {
    const { courses, connections } = await agent(way);
    moodle.addFault({ path: "/moodle/", status: 503 });
    await fails(courses.list(), "httpStatus");
    moodle.clearFaults();
    moodle.addFault({ path: "/moodle/", drop: "midway", times: 1 });
    await fails(courses.list(), "network");
    assert.equal((await courses.list()).answer.length, 2);
    const { session, key } = await connections.vault.read();
    assert.equal((session ?? key)?.health.problem, null);
  });
}
