/** Invented data. Nothing here comes from a real Moodle site. */

export interface FakeFile {
  /** Course module id, as in mod/resource/view.php?id=… */
  id: number;
  name: string;
  type: string;
  body: Buffer;
}

export interface FakeCourse {
  id: number;
  shortName: string;
  fullName: string;
  files: FakeFile[];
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

export function sampleCourses(): FakeCourse[] {
  return [
    {
      id: 2,
      shortName: "ASTRO1",
      fullName: "Astronomie imaginaire",
      files: [
        {
          id: 11,
          name: "Énoncé TP1.txt",
          type: "text/plain; charset=utf-8",
          body: Buffer.from("Dessiner la carte d'une étoile inventée.\n"),
        },
        {
          id: 12,
          name: "plan-du-cours.pdf",
          type: "application/pdf",
          body: pdf("Plan du cours : planetes inventees"),
        },
      ],
    },
    {
      id: 3,
      shortName: "RES&PROTO",
      fullName: "Réseaux & protocoles <fictifs>",
      files: [
        {
          id: 21,
          name: "adressage.csv",
          type: "text/csv; charset=utf-8",
          body: Buffer.from("poste;adresse\nA;192.0.2.10\nB;192.0.2.11\n"),
        },
      ],
    },
  ];
}

export function sampleEvents(): FakeEvent[] {
  const modified = new Date("2027-03-01T09:00:00Z");
  return [
    {
      id: 101,
      summary: "TP1 : carte du ciel is due",
      description: "Rendre un seul fichier, au format PDF ; nom libre.\nMerci.",
      start: new Date("2027-03-26T22:59:00Z"), // 23:59 in Paris, winter time
      modified,
      courseId: 2,
    },
    {
      id: 102,
      summary:
        "Compte rendu « réseau étoilé » avec un titre assez long pour être coupé sur deux lignes is due",
      description: "",
      start: new Date("2027-03-29T21:59:00Z"), // 23:59 in Paris, summer time
      modified,
      courseId: 3,
    },
    {
      id: 103,
      summary: "Réunion de groupe",
      description: "Événement personnel, sans cours.",
      start: new Date("2027-04-02T08:00:00Z"),
      minutes: 90,
      modified,
    },
  ];
}

/** Smallest valid one-page PDF showing one line of plain ASCII text. */
function pdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = out.length;
    out += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const size = objects.length + 1;
  const table = `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}`;
  return Buffer.from(
    `${out}${table}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`,
    "latin1",
  );
}
