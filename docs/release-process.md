# Agent release process

Story F2 (PT-11). Releases are built, tested, signed and published by GitHub Actions (`.github/workflows/release-agent.yml`). Nothing is built by hand.

## Release a new agent version

1. Optional: bump `<Version>` in `agent-windows/ProductivityAgent.csproj` so local builds match (F6). The release itself takes its version from the tag.
2. Tag the merge commit and push the tag:
   ```
   git tag agent-v0.9.0
   git push origin agent-v0.9.0
   ```
3. The workflow then:
   - runs the agent unit tests (`agent-windows-tests`); **a failing test stops the release**;
   - takes the version from the tag (`agent-v0.9.0` builds `win-0.9.0`), so every released exe reports the tag's version (F6);
   - publishes the self-contained single-file exe;
   - signs it with Azure Trusted Signing and verifies the signature (once F1 secrets are set; until then the release notes say "Unsigned build");
   - writes `ProductivityAgent.exe.sha256`;
   - creates the GitHub release `agent-v0.9.0` with the exe and checksum;
   - registers the release with the server for auto-update (once F5 is built and its secrets are set).
4. The installer downloads `.../releases/latest/download/ProductivityAgent.exe` (`AGENT_DOWNLOAD_URL`), so new installs get the release straight away.

Pull requests that touch the agent run the tests and build, and attach the exe as a workflow artifact for testing; they never publish a release.

## Run the tests locally

```
dotnet test agent-windows-tests
```

## Secrets (repository settings, Actions secrets)

| Secret | For |
|---|---|
| `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` | Service principal allowed to sign (F1) |
| `TRUSTED_SIGNING_ENDPOINT`, `TRUSTED_SIGNING_ACCOUNT`, `TRUSTED_SIGNING_PROFILE` | Azure Trusted Signing account and certificate profile (F1) |
| `RELEASE_REGISTER_URL`, `RELEASE_REGISTER_TOKEN` | Server endpoint that records new releases (F5) |

## Rolling out an agent update (F5)

Server: set `RELEASE_API_TOKEN` (long random string). GitHub secrets: `RELEASE_REGISTER_URL` = `https://<backend>/api/agent-releases`, `RELEASE_REGISTER_TOKEN` = the same token.

1. Tag `agent-vX.Y.Z`. CI builds, signs (F1), publishes the GitHub release and registers it. It appears under **Agent releases** on the canary channel at 0%. Unsigned builds are not registered.
2. Canary: the D8 canary PCs (update ring `canary`) take it within about 5 minutes. Check they report the new version and stay Healthy for a day.
3. Internal: switch the channel to `internal` for Techlogic's own PCs.
4. Stable 10%: switch to `stable`, rollout 10%.
5. Run the Windows test matrix (F9, `docs/test-matrix.md`), then **Record** the test pass with a link to the results. Rollout above 10% is blocked until this is done.
6. 50%, then 100% after a day each if rollbacks stay at 0.

What the agent does: downloads, checks SHA-256 and that the exe is signed by Techlogic, swaps the exe (the previous one is kept as `ProductivityAgent.old.exe`) and restarts. If the new version has no accepted heartbeat within 10 minutes, the previous exe restores itself and reports the rollback.

What the server does: one rollback on canary/internal, or `UPDATE_ROLLBACK_PAUSE_COUNT` (default 2) within 24 hours on stable, pauses the release and emails `PROVIDER_ALERT_EMAIL`. **Roll back** moves devices on that version back to the newest older active release.

Per-machine installs (admin installer or MSI, under Program Files) are updated by the `TechlogicProductivity` service (PT-118): it asks `/api/monitoring/machine-policy` every 5 minutes and installs a signed release offered to it with the same checks. Releases also publish `TechlogicProductivity.msi` under a stable name for the admin installer. See `docs/deployment-options.md`.
