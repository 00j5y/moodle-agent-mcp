import { mkdirSync, writeFileSync } from "node:fs";
import { Home } from "./agent.ts";
import { startFakeMoodle } from "./fake-moodle/server.ts";

/**
 * Draws the images of the README: what `remind` really writes, from the
 * invented deadlines of the fake Moodle.
 */
const HOUR = 3_600_000;
const LANGUAGES = {
  en: {
    file: "docs/demo.svg",
    typed: "node dist/cli.js remind",
    titles: [
      "Lab report on eclipses is due",
      "Essay on the origin of comets is due",
      "Quiz: phases of the Moon closes",
    ],
  },
  fr: {
    file: "docs/demo.fr.svg",
    typed: "node dist/cli.js remind --lang fr",
    titles: [
      "Compte rendu sur les éclipses à rendre",
      "Dissertation sur l'origine des comètes à rendre",
      "Test : phases de la Lune, fermeture",
    ],
  },
};

mkdirSync("docs", { recursive: true });
for (const [language, { file, typed, titles }] of Object.entries(LANGUAGES)) {
  const moodle = await startFakeMoodle();
  const home = new Home();
  home.env.MOODLE_AGENT_CALENDAR_URL = moodle.calendarUrl;
  home.env.MOODLE_AGENT_TIMEZONE = "Europe/Paris";
  home.env.MOODLE_AGENT_LANG = language;
  moodle.events.splice(
    0,
    Infinity,
    ...[2.9, 47.9, 6.9 * 24].map((hours, index) => ({
      id: index + 1,
      summary: titles[index] ?? "",
      description: "",
      start: new Date(Date.now() + hours * HOUR),
      modified: new Date(),
    })),
  );
  try {
    await home.run(["settings", "destinations", "terminal"]);
    const written = await home.run(["remind"]);
    writeFileSync(file, draw(typed, written.trim().split("\n")));
  } finally {
    await moodle.close();
    home.remove();
  }
  console.log(file);
}

function draw(typed: string, lines: string[]): string {
  const height = 86 + lines.length * 24;
  const text = lines
    .map((line, index) => {
      const color = /^[“«]/.test(line) ? "#c6b2ff" : "#d7d7e0";
      return `<text x="28" y="${98 + index * 24}" fill="${color}">${asXml(line)}</text>`;
    })
    .join("\n");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 ${height + 24}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="15">
<title>${asXml(typed)}</title>
<rect width="760" height="${height + 24}" rx="12" fill="#0b0b12"/>
<circle cx="26" cy="24" r="5" fill="#3a3a48"/><circle cx="44" cy="24" r="5" fill="#3a3a48"/><circle cx="62" cy="24" r="5" fill="#3a3a48"/>
<text x="28" y="66" fill="#8a8a99">$ <tspan fill="#ffffff">${asXml(typed)}</tspan></text>
${text}
</svg>
`;
}

function asXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
