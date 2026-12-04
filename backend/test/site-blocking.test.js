import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normaliseSites, blockingActive } from '../src/lib/site-blocking.js';
import { officeConfig } from '../src/lib/monitoring-rollup.js';

test('PT-110: sites are cleaned to bare domains, invalid and duplicate entries dropped', () => {
  assert.deepEqual(
    normaliseSites('https://www.YouTube.com/watch?v=1\ninstagram.com, *.tiktok.com\n\nnot a site\nyoutube.com\nlocalhost'),
    ['youtube.com', 'instagram.com', 'tiktok.com'],
  );
  assert.deepEqual(normaliseSites(null), []);
});

test('PT-110: blocking applies always, or only during office hours, and never when off', () => {
  const cfg = officeConfig({ officeStart: '09:00', officeEnd: '17:00', workingDays: '1,2,3,4,5', timezone: 'Europe/London' });
  const tueNoon = new Date('2026-12-01T12:00:00Z');
  const tueNight = new Date('2026-12-01T21:00:00Z');
  assert.equal(blockingActive({ blockingEnabled: false, blockingMode: 'ALWAYS' }, cfg, tueNoon), false);
  assert.equal(blockingActive({ blockingEnabled: true, blockingMode: 'ALWAYS' }, cfg, tueNight), true);
  assert.equal(blockingActive({ blockingEnabled: true, blockingMode: 'OFFICE_HOURS' }, cfg, tueNoon), true);
  assert.equal(blockingActive({ blockingEnabled: true, blockingMode: 'OFFICE_HOURS' }, cfg, tueNight), false);
});
