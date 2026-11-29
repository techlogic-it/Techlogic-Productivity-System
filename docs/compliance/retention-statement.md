# Data retention statement: workplace activity monitoring

**[Company name]**, processed by Techlogic

| Data | Kept for | How it is deleted |
|---|---|---|
| Detailed activity (app, window title, start and end time) | 90 days | Deleted automatically each night |
| Daily totals per person (active, idle, productive time) | For the contract, or until the company asks for deletion | Deleted on request or at contract end |
| Sign-in, lock and sign-out events | 90 days | Deleted automatically each night |
| Screenshots | 30 days | Image and record deleted automatically each night. Where the company uses its own storage, the company's bucket rules apply to the images |
| Work-tracker tasks | For the contract | Deleted on request or at contract end |
| Access log (who viewed or exported whose data) | For the contract | Deleted at contract end |
| Data on the PC waiting to upload | Until uploaded, at most 14 days or 50 MB | Removed by the agent; encrypted on disk |

When a person leaves, their record is deactivated; their data follows the periods above. A full deletion of one person's data can be requested from Techlogic support.

The deployment can shorten these periods (`MON_RETENTION_DAYS`, `MON_SCREENSHOT_RETENTION_DAYS`).
