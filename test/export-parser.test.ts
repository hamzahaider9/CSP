import { describe, expect, it } from 'vitest';
// The CLI is plain CommonJS (runs without a build step); vitest interops it.
import exporter from '../import-export.js';

const { parseExportText, wallToZonedISO, classifySystemLine } = exporter as {
  parseExportText: (
    text: string,
    opts: { group: string; jid: string; timezone: string; dateFormat?: string },
  ) => { events: any[]; stats: any };
  wallToZonedISO: (w: object, tz: string) => string;
  classifySystemLine: (t: string) => string;
};

const OPTS = {
  group: 'CSP - Administration',
  jid: '120363099999999999@g.us',
  timezone: 'Asia/Karachi',
};

describe('parseExportText', () => {
  it('parses Android 24h lines with Urdu intact', () => {
    const urdu = 'مشین نمبر 03 کا بلور دھواں مار رہا ہے';
    const { events, stats } = parseExportText(`10/07/2026, 17:22 - Nadeem CSP: ${urdu}\n`, OPTS);
    expect(stats.messages).toBe(1);
    expect(events[0]).toMatchObject({
      source_group: 'CSP - Administration',
      source_group_jid: OPTS.jid,
      sender_name: 'Nadeem CSP',
      sender_number: null,
      ts: '2026-07-10T17:22:00+05:00',
      message_type: 'text',
      raw_text: urdu,
      backfill: true,
      bridge_version: '1.0.0',
    });
  });

  it('parses Android 12h (am/pm) lines', () => {
    const { events } = parseExportText('10/07/2026, 5:22 pm - Ali Raza: chalu karo\n', OPTS);
    expect(events[0].ts).toBe('2026-07-10T17:22:00+05:00');
    const am = parseExportText('10/07/2026, 12:05 am - Ali Raza: raat\n', OPTS);
    expect(am.events[0].ts).toBe('2026-07-10T00:05:00+05:00');
    const noon = parseExportText('10/07/2026, 12:05 PM - Ali Raza: dopahar\n', OPTS);
    expect(noon.events[0].ts).toBe('2026-07-10T12:05:00+05:00');
  });

  it('parses iOS bracketed lines with seconds', () => {
    const { events } = parseExportText(
      '[11/07/2026, 9:05:33 AM] Siddique: report done\n',
      OPTS,
    );
    expect(events[0].ts).toBe('2026-07-11T09:05:33+05:00');
    expect(events[0].sender_name).toBe('Siddique');
    expect(events[0].raw_text).toBe('report done');
  });

  it('joins multi-line messages', () => {
    const txt =
      '10/07/2026, 17:22 - Ali Raza: line one\nline two\nline three\n' +
      '10/07/2026, 17:23 - Ali Raza: next\n';
    const { events } = parseExportText(txt, OPTS);
    expect(events).toHaveLength(2);
    expect(events[0].raw_text).toBe('line one\nline two\nline three');
    expect(events[1].raw_text).toBe('next');
  });

  it('emits media-omitted system notes and never drops the timeline entry', () => {
    const { events, stats } = parseExportText(
      '10/07/2026, 17:25 - Ali Raza: <Media omitted>\n',
      OPTS,
    );
    expect(stats.media_notes).toBe(1);
    expect(events[0].message_type).toBe('system');
    expect(events[0].system_action).toBe('media_omitted');
    expect(events[0].raw_text).toContain('Ali Raza');
  });

  it('handles iOS media placeholders and attached-file names', () => {
    const a = parseExportText('[10/07/2026, 5:25:00 PM] Ali Raza: image omitted\n', OPTS);
    expect(a.events[0].system_action).toBe('media_omitted');
    const b = parseExportText(
      '[10/07/2026, 5:26:00 PM] Ali Raza: <attached: 00000042-PHOTO-2026-07-10.jpg>\n',
      OPTS,
    );
    expect(b.events[0].system_action).toBe('media_omitted');
    expect(b.events[0].raw_text).toContain('00000042-PHOTO-2026-07-10.jpg');
  });

  it('classifies system lines (no "Sender:" part)', () => {
    const txt =
      '09/07/2026, 08:00 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.\n' +
      '10/07/2026, 17:26 - Ali Raza added +92 300 7654321\n' +
      '10/07/2026, 17:27 - Nadeem left\n' +
      '10/07/2026, 17:28 - Ali Raza changed the subject from "M3" to "MACHINE 3 URGENT"\n';
    const { events, stats } = parseExportText(txt, OPTS);
    expect(stats.systems).toBe(4);
    expect(events.map((e) => e.system_action)).toEqual([
      'notice',
      'participant_add',
      'participant_remove',
      'subject_change',
    ]);
    expect(events.every((e) => e.message_type === 'system')).toBe(true);
  });

  it('extracts E.164 numbers for unsaved-contact senders', () => {
    const { events } = parseExportText('10/07/2026, 17:23 - +92 345 1234567: Ok sir\n', OPTS);
    expect(events[0].sender_number).toBe('+923451234567');
    expect(events[0].sender_name).toBeNull();
    expect(events[0].raw_text).toBe('Ok sir');
  });

  it('strips invisible directional marks but never strips Urdu', () => {
    const urdu = 'میٹر ریڈنگ 4521';
    const { events } = parseExportText(
      `‎10/07/2026, 17:22 - Ali: ‎${urdu}\n`,
      OPTS,
    );
    expect(events[0].raw_text).toBe(urdu);
  });

  it('event ids are deterministic across re-imports and distinct for repeats', () => {
    const txt =
      '10/07/2026, 17:22 - Ali: Ok\n' +
      '10/07/2026, 17:22 - Ali: Ok\n'; // same minute, same text, twice
    const one = parseExportText(txt, OPTS);
    const two = parseExportText(txt, OPTS);
    expect(one.events[0].event_id).toBe(two.events[0].event_id);
    expect(one.events[1].event_id).toBe(two.events[1].event_id);
    expect(one.events[0].event_id).not.toBe(one.events[1].event_id);
    expect(one.events[0].event_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('classifies iOS system lines despite the chat-title pseudo-sender', () => {
    // iOS exports prefix system lines with the chat title and mark the
    // system text with U+200E.
    const { events } = parseExportText(
      '[10/07/2026, 5:22:31 PM] CSP - Administration: ‎You added Ali Raza\n',
      OPTS,
    );
    expect(events[0].message_type).toBe('system');
    expect(events[0].system_action).toBe('participant_add');
    expect(events[0].sender_name).toBeNull();
    expect(events[0].raw_text).toBe('You added Ali Raza');
  });

  it('does not mistake a real message that merely starts with U+200E-marked media text', () => {
    const { events } = parseExportText(
      '[10/07/2026, 5:23:00 PM] Nadeem CSP: ‎image omitted\n',
      OPTS,
    );
    expect(events[0].system_action).toBe('media_omitted');
    expect(events[0].raw_text).toContain('Nadeem CSP'); // sender preserved in the note
  });

  it('keeps Android system lines whole when the subject contains a colon', () => {
    const { events } = parseExportText(
      '10/07/2026, 17:28 - Ali Raza changed the subject from "M3" to "M3: urgent"\n',
      OPTS,
    );
    expect(events[0].message_type).toBe('system');
    expect(events[0].system_action).toBe('subject_change');
    expect(events[0].raw_text).toBe('Ali Raza changed the subject from "M3" to "M3: urgent"');
  });

  it('parses Arabic-Indic digit timestamps without touching message content', () => {
    const urduDigitsText = 'میٹر ریڈنگ ۴۵۲۱';
    const { events } = parseExportText(
      `۱۰/۰۷/۲۰۲۶, ۱۷:۲۲ - Ali: ${urduDigitsText}\n`,
      OPTS,
    );
    expect(events[0].ts).toBe('2026-07-10T17:22:00+05:00');
    expect(events[0].raw_text).toBe(urduDigitsText); // ۴۵۲۱ NOT transliterated
  });

  it('distinct same-minute messages never collide on event_id (sender/text boundary)', () => {
    const txt =
      '10/07/2026, 17:22 - Ahmed: Khan ok\n' +
      '10/07/2026, 17:22 - Ahmed Khan: ok\n';
    const { events } = parseExportText(txt, OPTS);
    expect(events).toHaveLength(2);
    expect(events[0].event_id).not.toBe(events[1].event_id);
  });

  it('supports MDY date order when asked', () => {
    const { events } = parseExportText('07/10/2026, 17:22 - Ali: hi\n', {
      ...OPTS,
      dateFormat: 'MDY',
    });
    expect(events[0].ts).toBe('2026-07-10T17:22:00+05:00');
  });

  it('supports 2-digit years', () => {
    const { events } = parseExportText('10/07/26, 17:22 - Ali: hi\n', OPTS);
    expect(events[0].ts).toBe('2026-07-10T17:22:00+05:00');
  });

  it('counts unparseable leading junk as skipped, not as content', () => {
    const { events, stats } = parseExportText(
      'garbage line before any timestamp\n10/07/2026, 17:22 - Ali: hi\n',
      OPTS,
    );
    expect(stats.skipped_lines).toBe(1);
    expect(events).toHaveLength(1);
  });

  it('handles a realistic mixed English/Urdu/Roman-Urdu export end-to-end', () => {
    const txt = [
      '09/07/2026, 08:00 - Messages and calls are end-to-end encrypted. No one outside of this chat can read them.',
      '09/07/2026, 08:01 - Ali Raza created group "CSP - Administration"',
      '09/07/2026, 08:05 - Ali Raza added you',
      '10/07/2026, 09:12 - Nadeem CSP: Machine 3 chalu hai',
      '10/07/2026, 09:15 - +92 300 1112223: G sir theek hai',
      '10/07/2026, 17:22 - Nadeem CSP: مشین نمبر 03 کا بلور دھواں مار رہا ہے',
      '10/07/2026, 17:25 - Nadeem CSP: <Media omitted>',
      '10/07/2026, 17:30 - Ali Raza: mistri ko bhejo',
      'aur foreman ko batao',
    ].join('\n');
    const { events, stats } = parseExportText(txt, OPTS);
    expect(stats.messages).toBe(4);
    expect(stats.systems).toBe(3);
    expect(stats.media_notes).toBe(1);
    expect(events).toHaveLength(8);
    expect(events[7].raw_text).toBe('mistri ko bhejo\naur foreman ko batao');
  });
});

describe('wallToZonedISO', () => {
  it('converts PKT wall time with the right offset', () => {
    expect(
      wallToZonedISO({ year: 2026, month: 7, day: 10, hour: 17, minute: 22, second: 0 }, 'Asia/Karachi'),
    ).toBe('2026-07-10T17:22:00+05:00');
  });
});

describe('classifySystemLine', () => {
  it('maps the common WhatsApp system phrasings', () => {
    expect(classifySystemLine('Ali Raza added +92 300 7654321')).toBe('participant_add');
    expect(classifySystemLine("Bilal joined using this group's invite link")).toBe('participant_add');
    expect(classifySystemLine('Ali Raza removed Nadeem')).toBe('participant_remove');
    expect(classifySystemLine('Nadeem left')).toBe('participant_remove');
    expect(classifySystemLine('Ali changed the subject from "a" to "b"')).toBe('subject_change');
    expect(classifySystemLine("You're now an admin")).toBe('notice');
  });
});
