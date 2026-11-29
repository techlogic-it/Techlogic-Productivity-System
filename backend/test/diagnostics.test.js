import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingRequest, requestBundle, storeBundle, runDiagnosticsRetention, MAX_BUNDLE_BYTES } from '../src/lib/diagnostics.js';

// In-memory diagnosticBundle delegate with just the queries the lib uses.
function fakeDb(rows = []) {
  let n = 0;
  const match = (r, where) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('gte' in v) return r[k] >= v.gte;
      if ('lt' in v) return r[k] < v.lt;
    }
    return r[k] === v;
  });
  return {
    rows,
    diagnosticBundle: {
      findFirst: async ({ where }) => rows.filter((r) => match(r, where)).sort((a, b) => b.requestedAt - a.requestedAt)[0] ?? null,
      create: async ({ data }) => { const r = { id: `b${++n}`, requestedAt: new Date(), ...data }; rows.push(r); return r; },
      update: async ({ where, data }) => Object.assign(rows.find((r) => r.id === where.id), data),
      deleteMany: async ({ where }) => {
        const gone = rows.filter((r) => match(r, where));
        gone.forEach((g) => rows.splice(rows.indexOf(g), 1));
        return { count: gone.length };
      },
    },
  };
}
const zip = (size = 100) => { const b = Buffer.alloc(size); b.writeUInt32LE(0x04034b50, 0); return b; };

test('a request is answered once, then stored and closed', async () => {
  const db = fakeDb();
  const first = await requestBundle({ device: { id: 'd1', organisationId: 'o1' }, portalUserId: 'u1' }, db);
  const again = await requestBundle({ device: { id: 'd1', organisationId: 'o1' }, portalUserId: 'u1' }, db);
  assert.equal(again.alreadyRequested, true);
  assert.equal(again.id, first.id);
  assert.ok(await pendingRequest('d1', new Date(), db));
  const r = await storeBundle('d1', zip(), new Date(), db);
  assert.equal(r.ok, true);
  assert.equal(db.rows[0].status, 'UPLOADED');
  assert.equal(await pendingRequest('d1', new Date(), db), null);
  assert.equal((await storeBundle('d1', zip(), new Date(), db)).status, 409); // nothing open any more
});

test('uploads are validated', async () => {
  const db = fakeDb();
  await requestBundle({ device: { id: 'd1' } }, db);
  assert.equal((await storeBundle('d1', Buffer.alloc(0), new Date(), db)).status, 400);
  assert.equal((await storeBundle('d1', Buffer.from('hello world'), new Date(), db)).status, 400);
  assert.equal((await storeBundle('d1', zip(MAX_BUNDLE_BYTES + 1), new Date(), db)).status, 413);
});

test('requests older than 48 h are not offered; retention deletes old rows', async () => {
  const now = new Date('2026-11-30T12:00:00Z');
  const db = fakeDb([
    { id: 'old', deviceId: 'd1', status: 'REQUESTED', requestedAt: new Date('2026-11-27T12:00:00Z') },
    { id: 'ancient', deviceId: 'd2', status: 'REQUESTED', requestedAt: new Date('2026-11-01T12:00:00Z') },
    { id: 'expired', deviceId: 'd3', status: 'UPLOADED', requestedAt: new Date('2026-11-10T12:00:00Z'), expiresAt: new Date('2026-11-24T12:00:00Z') },
    { id: 'fresh', deviceId: 'd4', status: 'UPLOADED', requestedAt: new Date('2026-11-29T12:00:00Z'), expiresAt: new Date('2026-12-13T12:00:00Z') },
  ]);
  assert.equal(await pendingRequest('d1', now, db), null);
  assert.deepEqual(await runDiagnosticsRetention(now, db), { deletedBundles: 1, deletedRequests: 1 });
  assert.deepEqual(db.rows.map((r) => r.id).sort(), ['fresh', 'old']);
});
