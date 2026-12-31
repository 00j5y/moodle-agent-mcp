import type { Files, MoodleFile } from "./course-model.ts";
import { Problem } from "./problem.ts";
import type { MoodleSite } from "./site.ts";

/** Where teachers' files are. Never what students or forums hold. */
const AREAS: Record<string, string[]> = {
  resource: ["mod_resource/content"],
  folder: ["mod_folder/content"],
  page: ["mod_page/content"],
  assign: ["mod_assign/introattachment", "mod_assign/intro"],
};
/** Moodle keeps at most 255 characters. */
const MAX_NAME = 1000;
const FILE = /^\/(?:webservice\/)?pluginfile\.php(\/.*)?$/;

/** Each file once, in the order of the addresses found on a page. */
export function filesAt(
  site: MoodleSite,
  type: string,
  addresses: string[],
): Files {
  const files = new Map<string, MoodleFile>();
  let hasRefusedFile = false;
  for (const address of addresses) {
    if (!partsOf(site, type, address)) continue;
    const file = fileAt(site, type, address);
    if (!file) hasRefusedFile = true;
    else if (!files.has(file.path)) files.set(file.path, file);
    // A document is a single file, and nothing else can stand for it.
    if (type === "resource") break;
  }
  return { files: [...files.values()], hasRefusedFile };
}

/**
 * The file behind an address found on a page. Null when it is not one of the
 * files that this type of item gives to read.
 */
export function fileAt(
  site: MoodleSite,
  type: string,
  address: string,
): MoodleFile | null {
  const found = partsOf(site, type, address);
  if (!found) return null;
  const { parts, isInQuery } = found;
  const rest = parts.slice(4);
  if (!rest.every(isPlain)) return null;
  // A number comes first in most areas: a version, not a folder.
  const names = /^\d+$/.test(rest[0] ?? "") && rest[1] ? rest.slice(1) : rest;
  return {
    name: names.join("/"),
    path: parts.map(encodeURIComponent).join("/"),
    isInQuery,
  };
}

/** The path of a file that a teacher gives, whatever its name is. */
function partsOf(site: MoodleSite, type: string, address: string) {
  const url = URL.parse(address, `${site.url}/`);
  if (!url || !site.contains(url)) return null;
  const [found, inPath] = FILE.exec(site.pathOf(url)) ?? [];
  if (found === undefined) return null;
  // Some sites put the path in the query instead.
  const path = inPath ?? url.searchParams.get("file") ?? "";
  const parts = path.split("/").map(inPath ? decoded : String);
  const [empty, context = "", component, area, ...names] = parts;
  const isGiven =
    empty === "" &&
    /^\d+$/.test(context) &&
    AREAS[type]?.includes(`${component}/${area}`) &&
    // The address of a folder is not one of a file.
    names.length > 0 &&
    !path.endsWith("/");
  return isGiven ? { parts, isInQuery: !inPath } : null;
}

/** Whether a part of a path stays one, for servers that decode it again too. */
function isPlain(part: string): boolean {
  return (
    part !== "" &&
    part.length <= MAX_NAME &&
    !/^\.\.?$|[/\\\0]/.test(decodedToTheEnd(part))
  );
}

/** Without any `%2e` left, however many times it was encoded. */
function decodedToTheEnd(text: string): string {
  if (!text.includes("%")) return text;
  const decoded: string[] = [];
  for (const char of text) {
    decoded.push(char);
    // What has just been decoded can end another code: `%25%32%65` is a dot.
    while (decoded.at(-3) === "%") {
      const code = decoded.slice(-2).join("");
      if (!/^[0-9a-f]{2}$/i.test(code)) break;
      decoded.splice(-3, 3, String.fromCharCode(Number.parseInt(code, 16)));
    }
  }
  return decoded.join("");
}

/**
 * Where to ask for it. A key needs another address than a session.
 *
 * The file comes from the program that reads the pages, which a page could
 * have taken control of. So it is checked again here, before any request: its
 * path must still be the one of a teacher's file, once the address is written.
 */
export function addressOf(
  site: MoodleSite,
  { path, isInQuery }: MoodleFile,
  token?: string,
): URL {
  const script = `${token ? "/webservice" : ""}/pluginfile.php`;
  const url = site.page(isInQuery ? script : script + path);
  if (isInQuery) url.searchParams.set("file", decoded(path));
  const isFile = Object.keys(AREAS).some(
    (type) => fileAt(site, type, url.href)?.path === path,
  );
  if (!isFile) throw new Problem("pageUnknown");
  if (token) url.searchParams.set("token", token);
  return url;
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
}

/** A number in the query of an address. */
export function numberIn(url: URL, name: string): number | null {
  const value = url.searchParams.get(name) ?? "";
  return /^\d{1,15}$/.test(value) ? Number(value) : null;
}
