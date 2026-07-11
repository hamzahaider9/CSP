import { describe, expect, it } from 'vitest';
import type { WAMessage } from '@whiskeysockets/baileys';
import {
  deterministicEventId,
  jidToE164,
  normalizeMessage,
  NormalizeContext,
  quotedTextOf,
  systemEvent,
} from '../src/normalize';

const GROUP_JID = '120363012345678901@g.us';
const PKT = 'Asia/Karachi';

function ctx(overrides: Partial<NormalizeContext> = {}): NormalizeContext {
  return {
    groups: { [GROUP_JID]: 'CSP - MACHINE #03' },
    timezone: PKT,
    ...overrides,
  };
}

// 2026-07-10 12:22:00 UTC -> 17:22 PKT
function fakeStamp(): number {
  return Math.floor(Date.UTC(2026, 6, 10, 12, 22, 0) / 1000);
}

describe('jidToE164', () => {
  it('converts a user JID to E.164', () => {
    expect(jidToE164('923451234567@s.whatsapp.net')).toBe('+923451234567');
  });
  it('strips device suffixes', () => {
    expect(jidToE164('923451234567:12@s.whatsapp.net')).toBe('+923451234567');
  });
  it('returns null for LID JIDs (anonymized senders)', () => {
    expect(jidToE164('123456789012345@lid')).toBeNull();
  });
  it('returns null for null/undefined', () => {
    expect(jidToE164(null)).toBeNull();
    expect(jidToE164(undefined)).toBeNull();
  });
});

describe('deterministicEventId', () => {
  it('is stable for identical inputs and UUID-shaped', () => {
    const a = deterministicEventId('x', 'y', 1);
    const b = deterministicEventId('x', 'y', 1);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('differs for different inputs', () => {
    expect(deterministicEventId('x', 'y', 1)).not.toBe(deterministicEventId('x', 'y', 2));
  });
});

describe('normalizeMessage', () => {
  it('normalizes a plain Urdu text message, contract-exact', async () => {
    const urdu = 'مشین نمبر 03 کا بلور دھواں مار رہا ہے';
    const msg = {
      key: {
        remoteJid: GROUP_JID,
        id: 'MSG1',
        participant: '923451234567@s.whatsapp.net',
        fromMe: false,
      },
      pushName: 'Nadeem CSP Operator',
      messageTimestamp: fakeStamp(),
      message: { conversation: urdu },
    } as unknown as WAMessage;

    const { event } = await normalizeMessage(msg, ctx());
    expect(event).not.toBeNull();
    expect(event).toMatchObject({
      source_group: 'CSP - MACHINE #03',
      source_group_jid: GROUP_JID,
      sender_name: 'Nadeem CSP Operator',
      sender_number: '+923451234567',
      ts: '2026-07-10T17:22:00+05:00',
      message_type: 'text',
      raw_text: urdu,
      caption: null,
      media: null,
      quoted_text: null,
      system_action: null,
      bridge_version: '1.0.0',
    });
    // exact contract keys, nothing extra
    expect(Object.keys(event!).sort()).toEqual(
      [
        'bridge_version',
        'caption',
        'event_id',
        'media',
        'message_type',
        'quoted_text',
        'raw_text',
        'sender_name',
        'sender_number',
        'source_group',
        'source_group_jid',
        'system_action',
        'ts',
      ].sort(),
    );
  });

  it('produces the same event_id for a redelivered message', async () => {
    const make = () =>
      ({
        key: { remoteJid: GROUP_JID, id: 'SAME', participant: '92345@s.whatsapp.net', fromMe: false },
        messageTimestamp: fakeStamp(),
        message: { conversation: 'hi' },
      }) as unknown as WAMessage;
    const one = await normalizeMessage(make(), ctx());
    const two = await normalizeMessage(make(), ctx());
    expect(one.event!.event_id).toBe(two.event!.event_id);
  });

  it('captures replies with quoted text', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG2', participant: '923451234567@s.whatsapp.net' },
      pushName: 'Ali Raza',
      messageTimestamp: fakeStamp(),
      message: {
        extendedTextMessage: {
          text: 'ठीک ہے، مکینک بھیج رہا ہوں',
          contextInfo: { quotedMessage: { conversation: 'بلور دھواں مار رہا ہے' } },
        },
      },
    } as unknown as WAMessage;
    const { event } = await normalizeMessage(msg, ctx());
    expect(event!.message_type).toBe('text');
    expect(event!.raw_text).toBe('ठीک ہے، مکینک بھیج رہا ہوں');
    expect(event!.quoted_text).toBe('بلور دھواں مار رہا ہے');
  });

  it('duplicates image captions into raw_text and requests a deferred media download', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG3', participant: '923451234567@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: { imageMessage: { caption: 'میٹر ریڈنگ', mimetype: 'image/jpeg' } },
    } as unknown as WAMessage;
    const { event, mediaRequest } = await normalizeMessage(msg, ctx());
    expect(event!.message_type).toBe('image');
    expect(event!.caption).toBe('میٹر ریڈنگ');
    expect(event!.raw_text).toBe('میٹر ریڈنگ');
    // media is patched in AFTER the event is persisted (never lose an
    // event to a slow download) — normalize only describes the download.
    expect(event!.media).toBeNull();
    expect(mediaRequest).toMatchObject({ mime: 'image/jpeg', originalName: null });
    expect(mediaRequest!.eventDate.toISOString()).toBe('2026-07-10T12:22:00.000Z');
  });

  it('handles documents (incl. documentWithCaption wrapper)', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG5', participant: '923451234567@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: { caption: 'LESCO bill', mimetype: 'application/pdf', fileName: 'bill.pdf' },
          },
        },
      },
    } as unknown as WAMessage;
    const { event, mediaRequest } = await normalizeMessage(msg, ctx());
    expect(event!.message_type).toBe('document');
    expect(event!.raw_text).toBe('LESCO bill');
    expect(event!.media).toBeNull();
    expect(mediaRequest).toMatchObject({ mime: 'application/pdf', originalName: 'bill.pdf' });
  });

  it('plain text messages carry no media request', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSGT', participant: '923451234567@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: { conversation: 'hi' },
    } as unknown as WAMessage;
    const { mediaRequest } = await normalizeMessage(msg, ctx());
    expect(mediaRequest).toBeUndefined();
  });

  it('unwraps ephemeral (disappearing) messages', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG6', participant: '923451234567@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: { ephemeralMessage: { message: { conversation: 'disappearing report' } } },
    } as unknown as WAMessage;
    const { event } = await normalizeMessage(msg, ctx());
    expect(event!.message_type).toBe('text');
    expect(event!.raw_text).toBe('disappearing report');
  });

  it('skips view-once media', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG7', participant: '923451234567@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'x' } } } },
    } as unknown as WAMessage;
    const res = await normalizeMessage(msg, ctx());
    expect(res.event).toBeNull();
    expect(res.skip).toBe('view-once');
  });

  it('skips unmapped groups and non-groups', async () => {
    const dm = {
      key: { remoteJid: '92345@s.whatsapp.net', id: 'X' },
      message: { conversation: 'dm' },
    } as unknown as WAMessage;
    expect((await normalizeMessage(dm, ctx())).skip).toBe('not-a-group');

    const other = {
      key: { remoteJid: '999@g.us', id: 'X' },
      message: { conversation: 'other group' },
    } as unknown as WAMessage;
    expect((await normalizeMessage(other, ctx())).skip).toBe('unmapped-group');
  });

  it('skips reactions/polls/stickers as unsupported', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG8', participant: '92345@s.whatsapp.net' },
      messageTimestamp: fakeStamp(),
      message: { reactionMessage: { text: '👍' } },
    } as unknown as WAMessage;
    expect((await normalizeMessage(msg, ctx())).skip).toBe('unsupported-type');
  });

  it('sets sender_number null (not wrong) for LID senders', async () => {
    const msg = {
      key: { remoteJid: GROUP_JID, id: 'MSG9', participant: '98765432101234@lid' },
      pushName: 'Siddique',
      messageTimestamp: fakeStamp(),
      message: { conversation: 'salaam' },
    } as unknown as WAMessage;
    const { event } = await normalizeMessage(msg, ctx());
    expect(event!.sender_number).toBeNull();
    expect(event!.sender_name).toBe('Siddique');
  });

  it('prefers participantPn when a newer server exposes it alongside a LID', async () => {
    const msg = {
      key: {
        remoteJid: GROUP_JID,
        id: 'MSG10',
        participant: '98765432101234@lid',
        participantPn: '923009876543@s.whatsapp.net',
      },
      messageTimestamp: fakeStamp(),
      message: { conversation: 'salaam' },
    } as unknown as WAMessage;
    const { event } = await normalizeMessage(msg, ctx());
    expect(event!.sender_number).toBe('+923009876543');
  });
});

describe('quotedTextOf', () => {
  it('falls back to type placeholders for media quotes', () => {
    expect(quotedTextOf({ imageMessage: {} } as never)).toBe('[image]');
    expect(quotedTextOf({ audioMessage: {} } as never)).toBe('[audio]');
    expect(quotedTextOf(null)).toBeNull();
  });
});

describe('systemEvent', () => {
  it('builds a contract-exact system event', () => {
    const e = systemEvent({
      groupJid: GROUP_JID,
      groupName: 'CSP - MACHINE #03',
      action: 'subject_change',
      text: 'Group subject changed to "M3 URGENT"',
      timezone: PKT,
      date: new Date(Date.UTC(2026, 6, 10, 12, 22, 0)),
      idParts: ['M3 URGENT'],
    });
    expect(e.message_type).toBe('system');
    expect(e.system_action).toBe('subject_change');
    expect(e.ts).toBe('2026-07-10T17:22:00+05:00');
    expect(e.media).toBeNull();
  });
});
