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
  { method: "GET", path: /^\/moodle\/course\/view\.php$/, params: ["id"] },
  {
    method: "GET",
    path: /^\/moodle\/mod\/resource\/view\.php$/,
    params: ["id"],
  },
  {
    method: "GET",
    path: /^\/moodle\/pluginfile\.php\/\d+\/mod_resource\/content\/\d+\/[^/]+$/,
    params: [],
  },
  {
    method: "GET",
    path: /^\/moodle\/webservice\/rest\/server\.php$/,
    params: ["wstoken", "wsfunction", "moodlewsrestformat"],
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
