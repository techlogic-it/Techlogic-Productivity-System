import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'zlib';
import { titlesEnabled } from '../src/lib/privacy.js';
import { zipFiles } from '../src/lib/zip.js';
import { buildSubjectAccessExport, toCsv } from '../src/lib/subject-access.js';

test('titles: global off wins, then team, then company, default on', () => {
  assert.equal(titlesEnabled({}), true);
  assert.equal(titlesEnabled({ globalOn: false, setting: { collectWindowTitles: true } }), false);
  assert.equal(titlesEnabled({ setting: { collectWindowTitles: false } }), false);
  assert.equal(titlesEnabled({ setting: { collectWindowTitles: false }, team: { collectWindowTitles: true } }), true);
  assert.equal(titlesEnabled({ setting: { collectWindowTitles: true }, team: { collectWindowTitles: false } }), false);
  assert.equal(titlesEnabled({ setting: { collectWindowTitles: false }, team: { collectWindowTitles: null } }), false);
});

// Reads the entries back out of a ZIP produced by zipFiles.
function unzip(buf) {
  const out = {};
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString('utf8');
    const data = zlib.inflateRawSync(buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size));
    assert.equal(zlib.crc32(data), buf.readUInt32LE(p + 14));
    out[name] = data.toString('utf8');
    p += 30 + nameLen + size;
  }
  assert.equal(buf.readUInt32LE(buf.length - 22), 0x06054b50);
  return out;
}

test('zip round-trips names and contents', () => {
  const z = unzip(zipFiles([{ name: 'a.txt', data: 'hello' }, { name: 'b/é.csv', data: Buffer.from('x,y\n1,2\n') }]));
  assert.deepEqual(z, { 'a.txt': 'hello', 'b/é.csv': 'x,y\n1,2\n' });
});

test('csv escapes commas and quotes, formats dates', () => {
  const csv = toCsv([{ a: 'x, "y"', b: new Date('2026-11-30T10:00:00Z') }], ['a', 'b']);
  assert.equal(csv, 'a,b\n"x, ""y""",2026-11-30T10:00:00.000Z\n');
});

test('subject access export holds every data set for the person', async () => {
  const rows = (r) => ({ findMany: async ({ where }) => (where.employeeId === 'e1' ? r : []) });
  const fake = {
    monitoredEmployee: { findUnique: async ({ where }) => (where.id === 'e1' ? { id: 'e1', displayName: 'Sam Doe', upn: 'sam@x.co', isActive: true, createdAt: new Date('2026-01-01'), organisation: { name: 'Acme' }, group: { name: 'Sales' } } : null) },
    activityEvent: rows([{ startTime: new Date('2026-11-30T09:00:00Z'), endTime: new Date('2026-11-30T09:05:00Z'), durationSec: 300, processName: 'EXCEL.EXE', windowTitle: 'Budget', isIdle: false, deviceId: 'd1' }]),
    activitySummary: rows([{ summaryDate: new Date('2026-11-30'), activeSec: 300 }]),
    sessionEvent: rows([{ occurredAt: new Date('2026-11-30T08:59:00Z'), type: 'LOGON', deviceId: 'd1' }]),
    workSession: rows([{ startTime: new Date('2026-11-30T09:00:00Z'), taskName: 'Report', client: { name: 'Big Co' } }]),
    monitoredScreenshot: rows([{ id: 's1', capturedAt: new Date('2026-11-30T09:01:00Z'), deviceId: 'd1' }]),
  };
  assert.equal(await buildSubjectAccessExport(fake, 'nobody'), null);
  const { zip, counts } = await buildSubjectAccessExport(fake, 'e1', new Date('2026-11-30T12:00:00Z'));
  assert.deepEqual(counts, { activityEvents: 1, summaries: 1, sessionEvents: 1, workSessions: 1, screenshots: 1 });
  const files = unzip(zip);
  assert.deepEqual(Object.keys(files).sort(), ['README.txt', 'activity-events.csv', 'daily-summaries.csv', 'person.csv', 'screenshots.csv', 'session-events.csv', 'work-sessions.csv']);
  assert.match(files['activity-events.csv'], /EXCEL\.EXE,Budget/);
  assert.match(files['work-sessions.csv'], /Report,Big Co/);
  assert.match(files['person.csv'], /Sam Doe,sam@x\.co,Acme,Sales/);
});
