export type ProblemCode =
  | "notConfigured"
  | "calendarNotSet"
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
  | "cannotStart"
  | "storeUnreadable"
  | "storeTooNew"
  | "storeNotPrivate"
  | "storeUnavailable"
  | "storeBusy"
  | "interrupted"
  | "keychainMissing"
  | "keychainRefused"
  | "keyPlace"
  | "keyLeft"
  | "vaultKeyMissing"
  | "vaultDamaged"
  | "badSite"
  | "insecureSite"
  | "siteNeeded"
  | "siteMoved"
  | "notMoodle"
  | "tooManyRedirects"
  | "maintenance"
  | "moodleError"
  | "sessionExpired"
  | "stepRequired"
  | "keyRefused"
  | "keyBlocked"
  | "serviceDisabled"
  | "badKey"
  | "browserMissing"
  | "browserFailed"
  | "profileLeft"
  | "noScreen"
  | "signInClosed"
  | "signInTimeout"
  | "cookieNotEnough"
  | "cancelled"
  | "badUsage"
  | "secretInArguments"
  | "secretMissing"
  | "busy"
  | "coursesNotSet"
  | "signInAgain"
  | "keyNotEnough"
  | "notAllowed"
  | "pageUnknown"
  | "pageTooHeavy"
  | "unknownSection"
  | "unknownItem"
  | "settingsUnreadable"
  | "unknownSetting"
  | "badDelays"
  | "badChanges"
  | "badQuietHours"
  | "badDestinations"
  | "unknownDeadline"
  | "sendFailed"
  | "sendTimeout";

/** The answer may be another one in a while: what was given can be kept. */
export function isPassing({ code, detail }: Problem): boolean {
  if (code === "httpStatus") return Number(detail) >= 500;
  return ["timeout", "network", "maintenance"].includes(code);
}

/**
 * A failure the user can be told about. It never carries a secret:
 * `detail` is only a status number, an error code, a local path or, for a
 * browser, the step that failed.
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
