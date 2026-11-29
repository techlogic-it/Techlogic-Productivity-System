# Agent authentication errors

Every agent-plane endpoint (`/api/monitoring/*` with a device bearer token) refuses a request with a JSON body that carries a machine-readable `code`:

```json
{ "code": "device_disabled", "error": "Device is disabled" }
```

The agent acts on `code`. `error` is for people reading logs and may change. Codes are a contract: add new ones, never rename or reuse old ones.

| HTTP | `code` | Cause | What the agent does (story A2) |
|---|---|---|---|
| 401 | `token_invalid` | No bearer token, malformed header, or token not found (rotated, device deleted, database restored) | Clear the token, re-enrol with the saved enrolment key, keep the spool, resume. At most one re-enrol attempt per 15 minutes. |
| 403 | `device_disabled` | An admin disabled the device, or its user was removed | Stop uploading but keep capture state. Keep sending heartbeats (`/heartbeat` accepts disabled devices, story D1). Resume automatically when re-enabled. |
| 410 | `device_retired` | The device was retired for good | Stop capture, delete the local spool, stay idle until reinstalled. |

Notes:

- A device in an unknown future status is refused as `device_disabled`, never `token_invalid`, so a new status can never trigger re-enrolment loops.
- `/heartbeat` uses `authenticateAgentAllowDisabled`; every other endpoint uses `authenticateAgent`. Retired and unknown tokens are refused on both.
- Source: `backend/src/middleware/agent-auth.js`. Tests: `backend/test/agent-auth.test.js` (`npm test` in `backend/`).
