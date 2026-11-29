# Agent release process

Story F2 (PT-11). Releases are built, tested, signed and published by GitHub Actions (`.github/workflows/release-agent.yml`). Nothing is built by hand.

## Release a new agent version

1. Bump `AgentInfo.Version` in `agent-windows/AgentLog.cs` (for example `win-0.9.0`) in a PR, and merge it.
2. Tag the merge commit and push the tag:
   ```
   git tag agent-v0.9.0
   git push origin agent-v0.9.0
   ```
3. The workflow then:
   - runs the agent unit tests (`agent-windows-tests`); **a failing test stops the release**;
   - checks the tag matches `AgentInfo.Version`; a mismatch stops the release;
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
