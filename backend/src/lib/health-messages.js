// Plain-English meaning and suggested action for every agent error code
// (log codes from agent-windows/AgentLog.cs) and every device health state.
// Shared by alert emails (E5) and the portal (D5). Keep in step with
// docs/support-runbook.md.

export const ERROR_MESSAGES = {
  PROXY_AUTH_REQUIRED: ['The company proxy is refusing the agent.', "Ask your IT team to allow the Techlogic server through the proxy for signed-in users."],
  PROXY_ERROR: ['The company proxy cannot reach the Techlogic server.', 'Ask your IT team to allow the Techlogic server through the proxy.'],
  DNS_FAILURE: ["The PC cannot find the Techlogic server's address.", 'Check the PC has internet access. If it does, ask your IT team to check DNS.'],
  TLS_ERROR: ['The secure connection to the server is being blocked.', 'Ask your IT team to exclude the Techlogic server from TLS (SSL) inspection, and check the PC clock is correct.'],
  CONNECTION_FAILED: ['The PC cannot connect to the Techlogic server.', 'Check the PC is online. If it is, ask your IT team to allow outbound HTTPS (port 443) to the Techlogic server.'],
  TIMEOUT: ['The server is not answering in time.', 'Usually temporary. If it keeps happening, check the network connection.'],
  NETWORK_ERROR: ['A network problem is stopping uploads.', 'Check the PC is online. Contact Techlogic support if it continues.'],
  OFFLINE: ['The PC could not upload activity.', 'Check the PC is online. Activity is saved on the PC and uploads when the connection returns.'],
  UPLOAD_FAILED: ['The server rejected an upload.', 'Contact Techlogic support if this continues for more than an hour.'],
  ENROLL_FAILED: ['The agent could not register with the server.', 'Download a fresh installer from the portal (Devices) and run it on the PC.'],
  TOKEN_REJECTED: ['The agent was asked to re-register.', 'No action needed: it re-registers by itself within minutes.'],
  DEVICE_DISABLED: ['This PC is retired in the portal, so nothing is recorded.', 'Restore the device on the Devices page if it should be monitored.'],
  SPOOL_LOCKED: ['Another program (often antivirus) is locking the agent\'s files.', 'Ask your IT team to exclude %LOCALAPPDATA%\TechlogicProductivity from antivirus scanning.'],
  STATE_WRITE_FAILED: ['The agent cannot save its settings on the PC.', 'Check the disk is not full, and ask IT to exclude the agent folder from antivirus scanning.'],
  SPOOL_CORRUPT: ['A few saved activity records were damaged and skipped.', 'No action needed unless it repeats.'],
  SCREENSHOT_CAPTURE_FAILED: ['Screenshots could not be taken.', 'Normal while the PC is locked. Contact support if it happens while the person is working.'],
  SCREENSHOT_UPLOAD_FAILED: ['Screenshots could not be uploaded.', "Check the company's screenshot storage in Settings, then contact support."],
  WORKTRACKER_FAILED: ['The work tracker widget had a problem.', 'Ask the person to sign out and back in.'],
  LOOP_ERROR: ['The agent hit an error and recovered.', 'No action needed unless it repeats.'],
  LOOP_RESTARTED: ['The agent restarted its recording after an error.', 'No action needed unless it happens several times a day.'],
  UNHANDLED: ['The agent hit an unexpected error.', 'Ask the person to sign out and back in, then contact Techlogic support.'],
  HEARTBEAT: ['The agent could not send its health report.', 'Usually a network problem; see the network checks.'],
  CONFIG_INVALID: ['The agent is not set up correctly.', 'Run the company installer again on the PC.'],
};

export function errorMessage(code) {
  const m = ERROR_MESSAGES[code];
  return m ? { text: m[0], action: m[1] } : code ? { text: `Agent reported ${code}.`, action: 'Contact Techlogic support with this code.' } : null;
}

export const STATE_MESSAGES = {
  HEALTHY: ['Working normally.', null],
  DEGRADED: ['Recording, but something is going wrong (see the last error).', 'Follow the suggested action for the last error.'],
  OFFLINE_EXPECTED: ['Off, signed out or asleep, or outside working hours.', null],
  SILENT: ['Not reporting during working hours, and the PC did not sign out cleanly.', 'Ask the user to sign out and back in. If it repeats, download diagnostics or contact Techlogic support.'],
  NOT_MONITORED: ['Sending data that is not being recorded (seat limit or removed person).', 'Free a seat, ask for more seats, or re-enable the person on the People page.'],
  NEVER_REPORTED: ['Installed but has never sent any data.', 'Check the PC is on and online, and that the installer finished. Run it again if unsure.'],
  STALE: ['No contact for over 7 days.', 'If the PC is no longer used, retire it on the Devices page.'],
  DISABLED: ['Retired in the portal; nothing is recorded.', null],
  RETIRED: ['Permanently retired.', null],
};

export function stateMessage(state) {
  const m = STATE_MESSAGES[state];
  return m ? { text: m[0], action: m[1] } : { text: state || 'Unknown', action: null };
}
