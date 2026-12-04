import { test } from 'node:test';
import assert from 'node:assert/strict';
import { siteKeyword, uncategorisedApps, uncategorisedSites } from '../src/lib/uncategorised.js';

test('PT-109: the site is the last part of a browser title', () => {
  assert.equal(siteKeyword('(3) Feed | LinkedIn - Work - Microsoft Edge'), 'linkedin');
  assert.equal(siteKeyword('How to cook - YouTube - Google Chrome'), 'youtube');
  assert.equal(siteKeyword('Inbox - jo@acme.com - Outlook \u2014 Mozilla Firefox'), 'outlook');
  assert.equal(siteKeyword('New Tab - Microsoft Edge'), null);
  assert.equal(siteKeyword(''), null);
});

test('PT-109: apps already classified, browsers and LOCKED are left out; biggest first', () => {
  const rows = [{ processName: 'njbar.exe', sec: 100 }, { processName: 'EXCEL.EXE', sec: 900 }, { processName: 'MSEDGE.EXE', sec: 5000 }, { processName: 'LOCKED', sec: 999 }, { processName: 'SAGE.EXE', sec: 300 }];
  assert.deepEqual(uncategorisedApps(rows, new Set(['EXCEL.EXE'])).map((a) => a.processName), ['SAGE.EXE', 'NJBAR.EXE']);
});

test('PT-109: sites a rule already catches are left out; titles of one site add up', () => {
  const rows = [
    { windowTitle: 'Feed | LinkedIn - Microsoft Edge', sec: 60 },
    { windowTitle: 'Jobs | LinkedIn - Microsoft Edge', sec: 40 },
    { windowTitle: 'Cats - YouTube - Microsoft Edge', sec: 500 },
  ];
  const sites = uncategorisedSites(rows, [{ keyword: 'youtube' }]);
  assert.deepEqual(sites.map((s) => [s.keyword, s.sec]), [['linkedin', 100]]);
});
