/** The ways a secret can be written: a search for one form would miss others. */
function formsOf(secret: string): Buffer[] {
  const raw = Buffer.from(secret);
  const base64 = [0, 1, 2].map((shift) =>
    // The first and last characters also depend on what is around.
    Buffer.concat([Buffer.alloc(shift), raw])
      .toString("base64")
      .replace(/=+$/, "")
      .slice(shift && 4, -1),
  );
  return [
    raw,
    Buffer.from(secret, "utf16le"),
    ...[
      encodeURIComponent(secret),
      encodeURIComponent(encodeURIComponent(secret)),
      JSON.stringify(secret).slice(1, -1),
      raw.toString("hex"),
      raw.toString("hex").toUpperCase(),
      ...base64,
      ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
    ].map((text) => Buffer.from(text)),
  ];
}

/** The secrets that are somewhere in `data`, whole and in any usual form. */
export function leaked(
  secrets: readonly string[],
  data: Buffer | string,
): string[] {
  const content = Buffer.from(data as string);
  // Parts of a short one would be found anywhere.
  for (const { length } of secrets) if (length < 8) throw new Error("short");
  return secrets.filter((secret) =>
    formsOf(secret).some((form) => content.includes(form)),
  );
}
