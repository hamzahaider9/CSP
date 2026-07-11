/**
 * Timezone helpers. The contract requires every `ts` to be ISO-8601 with the
 * configured zone's UTC offset (Asia/Karachi, +05:00). Implemented with Intl
 * so a future timezone change (or a zone with DST) still produces correct
 * offsets — no hardcoded "+05:00".
 */

interface WallParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let dtf = dtfCache.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, dtf);
  }
  return dtf;
}

function wallPartsOf(date: Date, timeZone: string): WallParts {
  const parts: Record<string, string> = {};
  for (const p of formatter(timeZone).formatToParts(date)) {
    parts[p.type] = p.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

/** UTC offset of `timeZone` at instant `date`, in minutes (PKT -> +300). */
export function offsetMinutes(date: Date, timeZone: string): number {
  const w = wallPartsOf(date, timeZone);
  const asUTC = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  // Compare at second granularity: the wall parts drop milliseconds.
  const dateSec = Math.floor(date.getTime() / 1000) * 1000;
  return Math.round((asUTC - dateSec) / 60000);
}

/** Formats an instant as ISO-8601 with the zone's offset: 2026-07-10T17:22:00+05:00 */
export function toZonedISO(date: Date, timeZone: string): string {
  const w = wallPartsOf(date, timeZone);
  const off = offsetMinutes(date, timeZone);
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const oh = String(Math.floor(abs / 60)).padStart(2, '0');
  const om = String(abs % 60).padStart(2, '0');
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return (
    `${p(w.year, 4)}-${p(w.month)}-${p(w.day)}` +
    `T${p(w.hour)}:${p(w.minute)}:${p(w.second)}${sign}${oh}:${om}`
  );
}

/**
 * Interprets wall-clock components as local time in `timeZone` and returns
 * the corresponding instant. Used by the backfill CLI: WhatsApp export
 * timestamps are wall times on the exporting phone (PKT).
 */
export function zonedWallToDate(w: WallParts, timeZone: string): Date {
  // Treat the wall time as UTC for a first guess, then correct by the zone
  // offset. Two iterations converge even across DST transitions.
  let guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  for (let i = 0; i < 2; i++) {
    const off = offsetMinutes(new Date(guess), timeZone);
    guess = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - off * 60000;
  }
  return new Date(guess);
}

/** Current hour (0-23) of the wall clock in `timeZone`. */
export function zonedHour(date: Date, timeZone: string): number {
  return wallPartsOf(date, timeZone).hour;
}

/** yyyy-mm-dd of the wall clock in `timeZone`, for backup naming/dedupe. */
export function zonedDateStamp(date: Date, timeZone: string): string {
  const w = wallPartsOf(date, timeZone);
  return `${String(w.year).padStart(4, '0')}-${String(w.month).padStart(2, '0')}-${String(w.day).padStart(2, '0')}`;
}
