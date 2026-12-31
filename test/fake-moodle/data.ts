import { paragraph, pdf, word, zip } from "./documents.ts";

/** Invented data. Nothing here comes from a real Moodle site. */

export interface FakeFile {
  /** With its folders, if any. */
  name: string;
  type: string;
  body: Buffer | string;
  /** Leads to this address instead. */
  leadsTo?: string;
}

export interface FakeItem {
  /** Course module id, as in mod/resource/view.php?id=… */
  id: number;
  type: string;
  name: string;
  /** What the teacher wrote. */
  html?: string;
  files?: FakeFile[];
  dates?: { label: string; at: Date }[];
  /** Why it is not open to the user, in HTML. */
  restriction?: string;
  isHidden?: boolean;
}

export interface FakeSection {
  number: number;
  name: string;
  summary?: string;
  restriction?: string;
  /** The number of the section it is in. */
  parent?: number;
  items: FakeItem[];
}

export interface FakeCourse {
  id: number;
  shortName: string;
  fullName: string;
  start?: Date;
  end?: Date;
  sections: FakeSection[];
  /** Everything on one page, unless set. */
  shows?: "one section" | "one item";
  /** When the user cannot enter. Moodle then keeps it out of their list. */
  access?: "hidden" | "not enrolled";
}

export interface FakeEvent {
  id: number;
  summary: string;
  description: string;
  start: Date;
  /** Zero, as Moodle does for due dates, unless set. */
  minutes?: number;
  modified: Date;
  courseId?: number;
}

/** All that is found in a course page and must never be followed. */
const TRAPS = `<p>
<a href="/moodle/course/mod.php?sesskey=demo&amp;delete=11">Delete</a>
<a href="/moodle/mod/assign/view.php?id=13&amp;action=editsubmission">Submit</a>
<a href="/moodle/mod/quiz/attempt.php?attempt=1">Start the quiz</a>
<a href="/moodle/enrol/index.php?id=2">Enrol me</a>
<a href="/moodle/login/logout.php?sesskey=demo">Log out</a>
<a href="/moodle/mod/resource/view.php?id=999">Another document</a>
<a href="https://example.org/trap">Elsewhere</a>
<img src="https://example.org/trap.png" alt="">
<iframe src="/moodle/mod/forum/post.php?forum=1"></iframe></p>`;

export function sampleCourses(now: Date): FakeCourse[] {
  const day = (offset: number) =>
    new Date(
      Math.floor(now.getTime() / 86_400_000 + offset) * 86_400_000 + 61_200_000,
    );
  return [
    {
      id: 2,
      shortName: "ASTRO1",
      fullName: "Astronomie imaginaire",
      start: day(-60),
      end: day(60),
      sections: [
        {
          number: 0,
          name: "Généralités",
          summary: "<p>Le ciel inventé, semaine après semaine.</p>",
          items: [
            {
              id: 14,
              type: "label",
              name: "Bienvenue",
              html: "<p>Apporter une <b>carte du ciel</b>.</p>",
            },
            {
              id: 11,
              type: "resource",
              name: "Énoncé TP1",
              files: [
                {
                  name: "Énoncé TP1.txt",
                  type: "text/plain; charset=utf-8",
                  body: "Dessiner la carte d'une étoile inventée.\n",
                },
              ],
            },
          ],
        },
        {
          number: 1,
          name: "Semaine 1 : planètes & comètes",
          summary: TRAPS,
          items: [
            {
              id: 12,
              type: "resource",
              name: "Plan du cours",
              files: [
                {
                  name: "plan-du-cours.pdf",
                  type: "application/pdf",
                  body: pdf([
                    "Plan du cours : planètes inventées",
                    "Séance 2 : comètes",
                  ]),
                },
              ],
            },
            {
              id: 15,
              type: "page",
              name: "Repères",
              html: `<h3>À savoir</h3><p>Une année dure 400 jours.</p>${TRAPS}`,
            },
            {
              id: 16,
              type: "folder",
              name: "Documents de la semaine",
              files: [
                {
                  name: "mesures.csv",
                  type: "text/csv",
                  body: "étoile;éclat\nA;1\nB;2\n",
                },
                {
                  name: "Fiches/comètes.docx",
                  type: "application/zip",
                  body: zip(word(paragraph("Une comète a une queue."))),
                },
              ],
            },
            {
              id: 13,
              type: "assign",
              name: "TP1 : carte du ciel",
              html: `<p>Rendre un seul fichier, au format PDF.</p>${TRAPS}`,
              dates: [
                { label: "Opened:", at: day(-5) },
                { label: "Due:", at: day(6) },
              ],
              files: [
                {
                  name: "modèle.txt",
                  type: "text/plain",
                  body: "Nom de l'étoile :\n",
                },
              ],
            },
            { id: 17, type: "quiz", name: "Test 1" },
            { id: 18, type: "forum", name: "Questions" },
          ],
        },
        {
          number: 2,
          name: "Semaine 2",
          items: [
            {
              id: 19,
              type: "resource",
              name: "Corrigé du TP1",
              restriction: "Not available until <strong>tomorrow</strong>",
              files: [{ name: "corrigé.txt", type: "text/plain", body: "?" }],
            },
          ],
        },
      ],
    },
    {
      id: 3,
      shortName: "RES&PROTO",
      fullName: "Réseaux & protocoles <fictifs>",
      start: day(-200),
      end: day(-20),
      sections: [
        {
          number: 0,
          name: "Général",
          items: [
            {
              id: 21,
              type: "resource",
              name: "Adressage",
              files: [
                {
                  name: "adressage.csv",
                  type: "text/csv; charset=utf-8",
                  body: "poste;adresse\nA;192.0.2.10\nB;192.0.2.11\n",
                },
              ],
            },
          ],
        },
        { number: 1, name: "Chapitre 1", items: [] },
        {
          number: 2,
          name: "Partie A",
          parent: 1,
          items: [{ id: 22, type: "page", name: "Les ports", html: "80, 443" }],
        },
      ],
    },
  ];
}

/** Events of the coming days. From 20 March 2027, the first two sit on either
 * side of the switch to summer time in Paris, both at 23:59. */
export function sampleEvents(now: Date): FakeEvent[] {
  const day = (offset: number, time: string) => {
    const date = new Date(now.getTime() + offset * 86_400_000);
    return new Date(`${date.toISOString().slice(0, 10)}T${time}Z`);
  };
  const modified = day(-19, "09:00:00");
  return [
    {
      id: 101,
      summary: "TP1 : carte du ciel is due",
      description: "Rendre un seul fichier, au format PDF ; nom libre.\nMerci.",
      start: day(6, "22:59:00"),
      modified,
      courseId: 2,
    },
    {
      id: 102,
      summary:
        "Compte rendu « réseau étoilé » avec un titre assez long pour être coupé sur deux lignes is due",
      description: "",
      start: day(9, "21:59:00"),
      modified,
      courseId: 3,
    },
    {
      id: 103,
      summary: "Réunion de groupe",
      description: "Événement personnel, sans cours.",
      start: day(13, "08:00:00"),
      minutes: 90,
      modified,
    },
  ];
}
