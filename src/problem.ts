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
  | "tooManyFiles"
  | "interrupted"
  | "notReadYet"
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
  | "signedOutMeanwhile"
  | "savedNotChecked"
  | "setupStopped"
  | "badAnswer"
  | "badUsage"
  | "secretInArguments"
  | "secretMissing"
  | "busy"
  | "coursesNotSet"
  | "signInAgain"
  | "sessionCut"
  | "pipeNeeded"
  | "badSessionInput"
  | "sessionRefused"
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
  | "sendTimeout"
  | "unknownDestination"
  | "badField"
  | "destinationNotSet"
  | "destinationRefused"
  | "destinationBusy"
  | "recipientRefused"
  | "templateRefused"
  | "messageRefused"
  | "mailNotEncrypted"
  | "serviceFailed"
  | "serviceUnreachable"
  | "serviceNotProven"
  | "serviceRedirected"
  | "unknownAgent"
  | "agentHasAnother"
  | "agentRefused"
  | "agentUnreadable"
  | "nothingToStart"
  | "autostartMissing"
  | "autostartRefused"
  | "autostartFailed"
  | "autostartBusy"
  | "autostartUnsure";

/** The answer may be another one in a while: what was given can be kept. */
export function isPassing({ code, detail }: Problem): boolean {
  if (code === "httpStatus") return Number(detail) >= 500;
  return ["timeout", "network", "maintenance"].includes(code);
}

/** Asking again would only give the same answer: the user must act first. */
export function isFinal({ code }: Problem): boolean {
  return [
    "destinationNotSet",
    "destinationRefused",
    "recipientRefused",
    "templateRefused",
  ].includes(code);
}

/**
 * A failure the user can be told about. It never carries a secret:
 * `detail` is only a status number, an error code, a local path or, for a
 * browser, the step that failed. For a destination, its name and a number.
 */
export class Problem extends Error {
  readonly code: ProblemCode;
  readonly detail: string;
  /** How long a service asked to be left alone. */
  readonly waitMs: number;

  constructor(code: ProblemCode, detail = "", waitMs = 0) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
    this.waitMs = waitMs;
  }
}
