import type { Event, User } from "./db.ts";

const pad = (n: number) => String(n).padStart(2, "0");

function isLeap(year: number) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Splits 'YYYY-MM-DD' or 'MM-DD' into parts; year is null when unknown. */
export function parseBirthday(b: string): { year: number | null; month: number; day: number } | null {
  const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(b);
  if (!m) return null;
  return { year: m[1] ? Number(m[1]) : null, month: Number(m[2]), day: Number(m[3]) };
}

export type BirthdayOccurrence = { user: User; date: string; age: number | null };

/** Birthday occurrences whose date falls in [from, to) (dates as 'YYYY-MM-DD'). */
export function birthdaysBetween(users: User[], from: string, to: string): BirthdayOccurrence[] {
  const out: BirthdayOccurrence[] = [];
  const y0 = Number(from.slice(0, 4));
  const y1 = Number(to.slice(0, 4));
  for (const user of users) {
    const b = user.birthday && parseBirthday(user.birthday);
    if (!b) continue;
    for (let y = y0; y <= y1; y++) {
      // Feb 29 birthdays are celebrated on Feb 28 in non-leap years.
      const day = b.month === 2 && b.day === 29 && !isLeap(y) ? 28 : b.day;
      const date = `${y}-${pad(b.month)}-${pad(day)}`;
      if (date >= from && date < to) out.push({ user, date, age: b.year ? y - b.year : null });
    }
  }
  return out;
}

export function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

// --- repeating events ----------------------------------------------------

/** The family's time zone: repeating events keep their wall-clock time in it across DST changes. */
export const TIME_ZONE = process.env.TZ || "Europe/Paris";

const partsFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

/** Wall-clock date ('YYYY-MM-DD') and time ('HH:MM') of an instant in the family's time zone. */
export function zonedParts(d: Date): { date: string; time: string } {
  const p = Object.fromEntries(partsFmt.formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** The instant at which the family's clocks show this date and time. */
export function zonedToUtc(date: string, time: string): Date {
  const naive = Date.parse(`${date}T${time}:00Z`);
  const offsetAt = (ts: number) => {
    const { date: d, time: t } = zonedParts(new Date(ts));
    return Date.parse(`${d}T${t}:00Z`) - Math.floor(ts / 60000) * 60000;
  };
  let utc = naive - offsetAt(naive);
  utc = naive - offsetAt(utc);
  return new Date(utc);
}

const dayNumber = (date: string) => Date.parse(`${date}T00:00:00Z`) / 86400000;
const fromDayNumber = (n: number) => new Date(n * 86400000).toISOString().slice(0, 10);
export const addDays = (date: string, n: number) => fromDayNumber(dayNumber(date) + n);

/** date + n months, or null when that day doesn't exist (the 31st in a 30-day month), like RRULE. */
function addMonths(date: string, n: number): string | null {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  const out = `${ny}-${pad(nm)}-${pad(d)}`;
  return new Date(`${out}T00:00:00Z`).getUTCDate() === d ? out : null;
}

export type Occurrence = { start: string; end: string | null };

/**
 * The occurrences of an event overlapping [from, to) (local dates 'YYYY-MM-DD').
 * A one-off event is its own single occurrence.
 */
export function occurrences(e: Event, from: string, to: string): Occurrence[] {
  const first = e.all_day ? { date: e.start, time: "" } : zonedParts(new Date(e.start));
  const durationMs = e.end ? Date.parse(e.all_day ? `${e.end}T00:00:00Z` : e.end) - Date.parse(e.all_day ? `${e.start}T00:00:00Z` : e.start) : 0;
  const spanDays = Math.max(1, Math.ceil(durationMs / 86400000));
  const at = (date: string): Occurrence => {
    if (e.all_day) return { start: date, end: e.end ? addDays(date, spanDays) : null };
    const start = zonedToUtc(date, first.time);
    return { start: start.toISOString(), end: e.end ? new Date(start.getTime() + durationMs).toISOString() : null };
  };
  // Keeps an occurrence when it overlaps the range (its last day is on or after `from`).
  const overlaps = (date: string, o: Occurrence) => {
    const endDate = !o.end ? addDays(date, 1) : e.all_day ? o.end : addDays(zonedParts(new Date(Date.parse(o.end) - 1)).date, 1);
    return date < to && endDate > from;
  };
  if (!e.repeat) {
    const o = at(first.date);
    return overlaps(first.date, o) ? [o] : [];
  }

  // Skip ahead to just before the range, then walk.
  const earliest = addDays(from, -spanDays);
  const gapDays = Math.max(0, dayNumber(earliest) - dayNumber(first.date));
  const step = e.repeat === "weekly" ? 7 : e.repeat === "monthly" ? 31 : 366;
  let k = Math.max(0, Math.floor(gapDays / step) - 1);
  const out: Occurrence[] = [];
  for (let guard = 0; guard < 1000; guard++, k++) {
    const date = e.repeat === "weekly" ? addDays(first.date, 7 * k) : addMonths(first.date, e.repeat === "monthly" ? k : 12 * k);
    if (!date) continue;
    if (date >= to || (e.repeat_until && date > e.repeat_until)) break;
    const o = at(date);
    if (overlaps(date, o)) out.push(o);
  }
  return out;
}

export function occurrenceTitle(e: Pick<Event, "title" | "start" | "occasion" | "year_unknown">, occurrenceStart: string): string {
  if (!e.occasion) return e.title;
  const years = e.year_unknown ? 0 : Number(occurrenceStart.slice(0, 4)) - Number(e.start.slice(0, 4));
  const emoji = e.occasion === "wedding" ? "💍" : "🎂";
  return `${emoji} ${e.title}${years > 0 ? ` (${years} an${years > 1 ? "s" : ""})` : ""}`;
}

// --- ICS ---------------------------------------------------------------

function escapeText(s: string) {
  return s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds lines longer than 75 octets, as required by RFC 5545. */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const ch of line) {
    const len = new TextEncoder().encode(ch).length;
    if (size + len > (parts.length ? 74 : 75)) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += ch;
    size += len;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

const icsDate = (date: string) => date.replace(/-/g, "");
const icsDateTime = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
/** Local wall-clock time, for repeating events written with a TZID. */
const icsLocal = (iso: string) => {
  const { date, time } = zonedParts(new Date(iso));
  return `${icsDate(date)}T${time.replace(":", "")}00`;
};
const RRULE_FREQ = { weekly: "WEEKLY", monthly: "MONTHLY", yearly: "YEARLY" } as const;

/** Europe/Paris rules (since 1996), so calendar apps place repeating events right across DST. */
const VTIMEZONE_PARIS = [
  "BEGIN:VTIMEZONE", "TZID:Europe/Paris",
  "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0100", "TZOFFSETTO:+0200", "TZNAME:CEST", "DTSTART:19700329T020000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
  "BEGIN:STANDARD", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0100", "TZNAME:CET", "DTSTART:19701025T030000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
  "END:VTIMEZONE",
];

export function buildIcs(opts: { name: string; host: string; events: Event[]; users: User[] }): string {
  const now = icsDateTime(new Date().toISOString());
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//family-portal//FR",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeText(opts.name)}`,
    "X-PUBLISHED-TTL:PT1H",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
  ];
  if (TIME_ZONE === "Europe/Paris") lines.push(...VTIMEZONE_PARIS);

  for (const e of opts.events) {
    lines.push("BEGIN:VEVENT", `UID:event-${e.id}@${opts.host}`, `DTSTAMP:${now}`);
    lines.push(`LAST-MODIFIED:${icsDateTime(e.updated_at)}`);
    if (e.all_day) {
      lines.push(`DTSTART;VALUE=DATE:${icsDate(e.start)}`);
      lines.push(`DTEND;VALUE=DATE:${icsDate(e.end ?? nextDay(e.start))}`);
    } else if (e.repeat) {
      lines.push(`DTSTART;TZID=${TIME_ZONE}:${icsLocal(e.start)}`);
      if (e.end) lines.push(`DTEND;TZID=${TIME_ZONE}:${icsLocal(e.end)}`);
    } else {
      lines.push(`DTSTART:${icsDateTime(e.start)}`);
      if (e.end) lines.push(`DTEND:${icsDateTime(e.end)}`);
    }
    if (e.repeat) {
      // UNTIL is inclusive: a date for all-day events, the end of that day otherwise.
      const until = !e.repeat_until ? "" : e.all_day ? `;UNTIL=${icsDate(e.repeat_until)}` : `;UNTIL=${icsDateTime(zonedToUtc(e.repeat_until, "23:59").toISOString())}`;
      lines.push(`RRULE:FREQ=${RRULE_FREQ[e.repeat]}${until}`);
    }
    // Ages can't change from year to year in a feed, so dates to remember just get their emoji.
    lines.push(`SUMMARY:${escapeText(e.occasion ? occurrenceTitle({ ...e, start: "0000" }, "0000") : e.title)}`);
    if (e.occasion) lines.push("TRANSP:TRANSPARENT");
    if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
    if (e.notes) lines.push(`DESCRIPTION:${escapeText(e.notes)}`);
    lines.push("END:VEVENT");
  }

  for (const u of opts.users) {
    const b = u.birthday && parseBirthday(u.birthday);
    if (!b) continue;
    // Start the recurrence on a leap year so Feb 29 birthdays still work.
    const start = `${b.year ?? 2000}${pad(b.month)}${pad(b.day)}`;
    const rrule = b.month === 2 && b.day === 29 ? "RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1" : "RRULE:FREQ=YEARLY";
    lines.push(
      "BEGIN:VEVENT",
      `UID:birthday-${u.id}@${opts.host}`,
      `DTSTAMP:${now}`,
      `DTSTART;VALUE=DATE:${start}`,
      rrule,
      `SUMMARY:${escapeText(`🎂 Anniversaire de ${u.name}`)}`,
      "TRANSP:TRANSPARENT",
      "END:VEVENT",
    );
  }

  lines.push("END:VCALENDAR");
  return lines.map(fold).join("\r\n") + "\r\n";
}
