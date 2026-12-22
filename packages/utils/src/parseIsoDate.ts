// Issue #219 — Shared ISO-8601 date string parser

export interface IsoDateParseResult {
  valid: boolean;
  date?: Date;
  error?: string;
}

export interface ParseIsoDateOptions {
  /** When true, reject dates strictly in the future. */
  rejectFuture?: boolean;
  /** When true, reject dates strictly in the past. */
  rejectPast?: boolean;
}

/**
 * Strict ISO-8601 parser for API boundaries (auth, delegation, workflow).
 * Accepts full date-time strings with `Z` or numeric offset; rejects date-only values.
 */
export function parseIsoDate(
  input: unknown,
  options: ParseIsoDateOptions = {}
): IsoDateParseResult {
  if (input == null) {
    return { valid: false, error: "missing" };
  }

  if (typeof input !== "string") {
    return { valid: false, error: "invalid_type" };
  }

  const trimmed = input.trim();
  if (trimmed === "") {
    return { valid: false, error: "missing" };
  }

  if (!isStrictIsoDateTime(trimmed)) {
    return { valid: false, error: "invalid_format" };
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    return { valid: false, error: "invalid_date" };
  }

  if (options.rejectFuture && date.getTime() > Date.now()) {
    return { valid: false, error: "future_not_allowed" };
  }

  if (options.rejectPast && date.getTime() < Date.now()) {
    return { valid: false, error: "past_not_allowed" };
  }

  return { valid: true, date };
}

function isStrictIsoDateTime(value: string): boolean {
  // Require calendar date + time + timezone (Z or ±HH:MM).
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value
    );
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return false;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return false;
  }

  // Numeric offset sign/hour/minute are capture groups 7-9.
  if (match[7] !== undefined) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return false;
    }
  }

  return true;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return isLeap ? 29 : 28;
  }
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}
