// Time helpers. Alcovia runs on IST (Asia/Kolkata, fixed +05:30, no DST).
// Every "now" value comes from data/meta.json, never from the system clock.

export const IST_OFFSET_MIN = 330;

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?$/;

function validDateParts(y, mo, d, h, mi, s) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return false;
  const check = new Date(Date.UTC(y, mo - 1, d));
  return check.getUTCFullYear() === y && check.getUTCMonth() === mo - 1 && check.getUTCDate() === d;
}

// Parse an ISO-8601 datetime. A datetime without an offset is read as IST
// (assumeIST) or rejected. Returns a Date, or null when the text is not valid.
export function parseDateTime(value, { assumeIST = false } = {}) {
  if (typeof value !== "string") return null;
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s = "0", ms = "0", z, sign, oh, om] = m;
  if (!validDateParts(+y, +mo, +d, +h, +mi, +s)) return null;
  let offsetMin;
  if (z) offsetMin = 0;
  else if (sign) {
    if (+oh > 14 || +om > 59) return null;
    offsetMin = (sign === "+" ? 1 : -1) * (+oh * 60 + +om);
  } else if (assumeIST) offsetMin = IST_OFFSET_MIN;
  else return null;
  const utcMs = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s, +ms.padEnd(3, "0")) - offsetMin * 60000;
  return new Date(utcMs);
}

function pad(n, width = 2) {
  return String(n).padStart(width, "0");
}

// Format a Date as an IST timestamp: 2026-12-28T17:30:00+05:30
export function formatIST(date) {
  const shifted = new Date(date.getTime() + IST_OFFSET_MIN * 60000);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+05:30`
  );
}

// Calendar date of an instant in IST: YYYY-MM-DD
export function istDateString(date) {
  return formatIST(date).slice(0, 10);
}

// Strict YYYY-MM-DD. Returns the string, or null when invalid.
export function parseDateOnly(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  return validDateParts(+y, +mo, +d, 0, 0, 0) ? `${y}-${mo}-${d}` : null;
}

// Progress logs mix ISO dates ("2026-11-06") and DD/MM/YYYY ("17/12/2026").
// Returns YYYY-MM-DD, or null when the text cannot be read with certainty.
export function parseLooseDate(value) {
  if (typeof value !== "string") return null;
  const iso = parseDateOnly(value);
  if (iso) return iso;
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const [, d, mo, y] = m;
  if (!validDateParts(+y, +mo, +d, 0, 0, 0)) return null;
  return `${y}-${mo}-${d}`;
}
