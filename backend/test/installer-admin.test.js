import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAdminInstallerBat } from '../src/lib/installer.js';


test('PT-118: the admin installer elevates, installs the MSI with the company key and checks the service', () => {
  const bat = buildAdminInstallerBat({ serverUrl: 'https://example.test', key: "k'ey", msiUrl: 'https://example.test/api/monitoring/agent-msi-download' });
  assert.match(bat, /-Verb RunAs/);
  assert.match(bat, /msiexec\.exe/);
  assert.match(bat, /\$Key = 'k''ey'/, 'key is quoted for PowerShell');
  assert.match(bat, /Get-Service -Name TechlogicProductivity/);
  assert.match(bat, /\r\n/, 'CRLF line endings for cmd.exe');
});
