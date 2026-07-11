import { describe, expect, it } from 'vitest';
import { offsetMinutes, toZonedISO, zonedHour, zonedWallToDate, zonedDateStamp } from '../src/time';

const PKT = 'Asia/Karachi';

describe('time helpers', () => {
  it('formats an instant as Asia/Karachi ISO-8601 with +05:00 offset', () => {
    // 2026-07-10 12:22:00 UTC == 17:22 PKT
    const d = new Date(Date.UTC(2026, 6, 10, 12, 22, 0));
    expect(toZonedISO(d, PKT)).toBe('2026-07-10T17:22:00+05:00');
  });

  it('rolls the date across midnight correctly', () => {
    // 2026-07-10 20:30 UTC == 2026-07-11 01:30 PKT
    const d = new Date(Date.UTC(2026, 6, 10, 20, 30, 0));
    expect(toZonedISO(d, PKT)).toBe('2026-07-11T01:30:00+05:00');
  });

  it('reports the PKT offset as +300 minutes', () => {
    expect(offsetMinutes(new Date('2026-07-10T00:00:00Z'), PKT)).toBe(300);
  });

  it('handles negative offsets in formatting', () => {
    const d = new Date(Date.UTC(2026, 0, 10, 12, 0, 0));
    expect(toZonedISO(d, 'America/New_York')).toBe('2026-01-10T07:00:00-05:00');
  });

  it('converts PKT wall time to the right instant', () => {
    const instant = zonedWallToDate(
      { year: 2026, month: 7, day: 10, hour: 17, minute: 22, second: 0 },
      PKT,
    );
    expect(instant.toISOString()).toBe('2026-07-10T12:22:00.000Z');
  });

  it('wall -> instant -> wall round-trips', () => {
    const wall = { year: 2026, month: 2, day: 1, hour: 0, minute: 5, second: 30 };
    const instant = zonedWallToDate(wall, PKT);
    expect(toZonedISO(instant, PKT)).toBe('2026-02-01T00:05:30+05:00');
  });

  it('zonedHour reflects the PKT wall clock', () => {
    expect(zonedHour(new Date('2026-07-10T01:00:00Z'), PKT)).toBe(6);
    expect(zonedHour(new Date('2026-07-10T18:30:00Z'), PKT)).toBe(23);
  });

  it('zonedDateStamp gives the PKT calendar date', () => {
    expect(zonedDateStamp(new Date('2026-07-10T20:30:00Z'), PKT)).toBe('2026-07-11');
  });
});
