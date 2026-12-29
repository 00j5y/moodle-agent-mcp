export type ProblemCode =
  | "notConfigured"
  | "badLink"
  | "insecureLink"
  | "badTimezone"
  | "timeout"
  | "network"
  | "redirected"
  | "httpStatus"
  | "tooBig"
  | "linkRefused"
  | "notCalendar"
  | "truncated"
  | "unexpected"
  | "storeUnreadable"
  | "storeTooNew"
  | "storeNotPrivate"
  | "storeUnavailable";

/**
 * A failure the user can be told about. It never carries the calendar link:
 * `detail` is only a status number, an error code or a local path.
 */
export class Problem extends Error {
  readonly code: ProblemCode;
  readonly detail: string;

  constructor(code: ProblemCode, detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}
