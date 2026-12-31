/**
 * Everything the fake Moodle accepts. Any other method, path or query
 * parameter is refused and logged, which is how tests prove the connector is
 * read-only. Kept apart from the connector on purpose: do not import one
 * from the other.
 */
const allowed: { method: string; path: RegExp; params: string[] }[] = [
  // Single sign-on. The only POST: the user's own browser submits this form.
  { method: "GET", path: /^\/cas\/login$/, params: ["service"] },
  { method: "POST", path: /^\/cas\/login$/, params: ["service"] },
  // Moodle.
  { method: "GET", path: /^\/moodle\/login\/index\.php$/, params: ["ticket"] },
  { method: "GET", path: /^\/moodle\/my\/$/, params: [] },
  {
    method: "GET",
    path: /^\/moodle\/user\/preferences\.php$/,
    params: [],
  },
  {
    method: "GET",
    path: /^\/moodle\/calendar\/view\.php$/,
    params: ["view", "time", "lookahead"],
  },
  {
    method: "GET",
    path: /^\/moodle\/user\/profile\.php$/,
    params: ["showallcourses"],
  },
  {
    method: "GET",
    path: /^\/moodle\/course\/view\.php$/,
    params: ["id", "section"],
  },
  {
    method: "GET",
    path: /^\/moodle\/mod\/(resource|page|folder|assign)\/view\.php$/,
    params: ["id"],
  },
  // Files that teachers put there: never those of students.
  {
    method: "GET",
    path: /^\/moodle\/pluginfile\.php(\/\d+\/(mod_(resource|page|folder)\/content|mod_assign\/introattachment)\/\d+(\/[^/]+)+)?$/,
    params: ["file"],
  },
  {
    method: "GET",
    path: /^\/moodle\/webservice\/pluginfile\.php(\/\d+\/(mod_(resource|page|folder)\/content|mod_assign\/introattachment)\/\d+(\/[^/]+)+)?$/,
    params: ["file", "token"],
  },
  {
    method: "GET",
    path: /^\/moodle\/webservice\/rest\/server\.php$/,
    params: [
      "wstoken",
      "wsfunction",
      "moodlewsrestformat",
      "userid",
      "returnusercount",
      "courseid",
      "courseids[0]",
    ],
  },
  {
    method: "GET",
    path: /^\/moodle\/calendar\/export_execute\.php$/,
    params: ["userid", "authtoken", "preset_what", "preset_time"],
  },
];

export function isAllowed(method: string, url: URL): boolean {
  const params = [...url.searchParams.keys()];
  return allowed.some(
    (entry) =>
      entry.method === method &&
      entry.path.test(url.pathname) &&
      params.every((param) => entry.params.includes(param)) &&
      new Set(params).size === params.length,
  );
}
