using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace ProductivityAgent;

// Windows port of the cross-platform reference agent (../agent). Same enrol →
// capture → ingest protocol and identical JSON shapes; only identity (user SID)
// and capture (Win32) differ. Console app — run as a Windows Service / scheduled
// task in production (see ../agent/README.md).
internal static class Program
{

    // Startup never waits for the network (story A1). Capture starts at once
    // with the last known policy (or defaults); enrolment and the policy fetch
    // run in the background with backoff until they succeed, and events are
    // spooled locally until a token exists. The only reasons to exit are a
    // fatal config error or the user session ending.
    //
    // WinForms' message loop (Application.Run) owns the main STA thread in
    // both modes, so the work-tracker widget can appear later when a policy
    // that enables it arrives (AgentAppContext).
    // F5: ends Application.Run from any thread (normal shutdown and flush follow).
    public static Action RequestExit { get; private set; } = () => { };

    [STAThread]
    private static int Main(string[] args)
    {
        // Per-Monitor V2 DPI awareness for the whole process, before any window
        // or screen call (B3). Without it, at 125%/150% scaling Windows reports
        // scaled-down screen sizes and screenshots only cover the top-left part.
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);

        // D3: the scheduled watchdog run (every minute) checks on the agent and
        // exits; it only writes to the log when it has to act.
        if (args.Any(a => a.Equals("--watchdog", StringComparison.OrdinalIgnoreCase)))
            return Watchdog.Run(args);

        // PT-118: the per-machine service (MSI) and its one-shot test mode.
        if (args.Any(a => a.Equals("--service", StringComparison.OrdinalIgnoreCase) || a.Equals("--service-once", StringComparison.OrdinalIgnoreCase)))
            return MachineService.Run(args);

        AgentLog.Init();
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            AgentLog.Error(LogCode.Unhandled, $"unhandled exception (terminating: {e.IsTerminating})", e.ExceptionObject as Exception);
        TaskScheduler.UnobservedTaskException += (_, e) =>
        {
            AgentLog.Error(LogCode.Unhandled, "unobserved task exception", e.Exception);
            e.SetObserved();
        };
        // H1: the uninstaller asks the agent to retire the device, because the
        // token is DPAPI-encrypted and only this user's agent can read it.
        if (args.Any(x => x.Equals("--retire", StringComparison.OrdinalIgnoreCase)))
            return RetireDevice(args);

        // F5: the previous exe watching a fresh update; rolls back if the new
        // version never confirms a heartbeat.
        if (args.Any(x => x.Equals("--update-guard", StringComparison.OrdinalIgnoreCase)))
            return Updater.RunGuard(args);

        // I3: ZIP of logs, diagnose report and redacted state on the desktop.
        if (args.Any(x => x.Equals("--bundle", StringComparison.OrdinalIgnoreCase)))
            return SupportBundle.Run(args);

        // I2: one command that tests everything and writes a report.
        if (args.Any(x => x.Equals("--diagnose", StringComparison.OrdinalIgnoreCase)))
            return Diagnose.Run(args, show: !args.Contains("--no-window"));

        AgentLog.Info(LogCode.Startup, $"agent starting (pid {Environment.ProcessId}, os {Environment.OSVersion.VersionString}, 64-bit {Environment.Is64BitProcess}, log dir {AgentLog.Directory ?? "none"})");

        // One agent per user session (A4). "Local\" scopes the mutex to this
        // session, so fast user switching still gets one agent per user. Two
        // copies would upload the same activity twice and fight over the spool.
        // F5: right after an update the previous agent may still be flushing.
        using var instance = SingleInstance.TryAcquire(args.Contains("--once"), args.Contains("--after-update") ? TimeSpan.FromSeconds(60) : TimeSpan.Zero);
        if (instance is null)
        {
            AgentLog.Info(LogCode.AlreadyRunning, "another agent is already running in this session, exiting");
            return 0;
        }
        try
        {
            var cfg = Config.Load(args);
            AgentLog.SetDebug(cfg.DebugLogging);
            var state = AgentState.Load(cfg.StatePath);
            var id = Identity.Get();
            AgentLog.Info(LogCode.Identity, $"identity: {id.DisplayName} ({id.LocalAccountKey}) on {id.DeviceName}, device {state.DeviceId ?? "not enrolled"}{(cfg.ClaimCode is null ? "" : ", claim code configured")}");

            // The one unrecoverable case: nothing to enrol with. Retrying cannot fix it.
            // H2: the key is passed once (installer) and kept encrypted in the
            // state (H1); later starts (sign-in, watchdog) do not carry it.
            if (!string.IsNullOrEmpty(cfg.EnrollmentKey) && string.IsNullOrEmpty(state.AgentToken) && state.EnrolledKey != cfg.EnrollmentKey)
            {
                state.EnrolledKey = cfg.EnrollmentKey;
                TrySaveState(cfg, state);
            }
            if (string.IsNullOrEmpty(cfg.EnrollmentKey) && !string.IsNullOrEmpty(state.EnrolledKey))
                cfg.UseSavedKey(state.EnrolledKey);
            if (string.IsNullOrEmpty(state.AgentToken) && string.IsNullOrEmpty(cfg.EnrollmentKey))
            {
                AgentLog.Error(LogCode.ConfigInvalid, "not enrolled and no enrollmentKey provided; reinstall with the company installer");
                return 1;
            }

            var initial = state.LastPolicy ?? Policy.Default();
            cfg.ApplyPolicyOverride(initial);
            var policy = new PolicyHolder(initial);
            AgentLog.Info(LogCode.Policy, $"starting with {(state.LastPolicy is null ? "default" : "last known")} policy: {initial.Describe()}");

            AgentLog.Info(LogCode.Startup, $"network: {AgentHttp.DescribeRoute(cfg.ServerUrl)}, user agent {AgentHttp.UserAgent}");
            AgentLog.Info(LogCode.Startup, $"display: {Capture.DescribeDisplays()}");

            var auth = new DeviceAuth(cfg, state);
            if (auth.Mode == DeviceMode.Retired)
                AgentLog.Warn(LogCode.DeviceRetired, "this device was retired by the server; staying idle until reinstalled");
            var agent = new Agent(cfg, state, id, policy, auth);
            // Sleep/hibernate (B1): the agent closes the open activity at the
            // moment of suspend so the time asleep is never counted.
            Microsoft.Win32.SystemEvents.PowerModeChanged += (_, e) => agent.OnPowerModeChanged(e.Mode);
            // A10 + C1: at sign-out/shutdown record the event, then save and upload.
            void OnSessionEnding(bool logoff)
            {
                agent.RecordSession(logoff ? SessionType.Logout : SessionType.Shutdown);
                agent.RecordAgentStop();
                agent.SaveForSessionEnd(logoff ? "sign-out" : "shutdown");
            }
            Microsoft.Win32.SystemEvents.SessionEnding += (_, e) => OnSessionEnding(e.Reason == Microsoft.Win32.SessionEndReasons.Logoff);
            // C1: lock, unlock, remote connect/disconnect.
            Microsoft.Win32.SystemEvents.SessionSwitch += (_, e) => agent.OnSessionSwitch(e.Reason);
#if DEBUG
            // Debug builds only: AGENT_TEST_SESSION_END=N simulates a sign-out N s
            // after start, then kills the process 3.5 s later like Windows would.
            if (int.TryParse(Environment.GetEnvironmentVariable("AGENT_TEST_SESSION_END"), out var endAfter) && endAfter > 0)
                _ = Task.Run(async () =>
                {
                    await Task.Delay(endAfter * 1000);
                    OnSessionEnding(logoff: true);
                    await Task.Delay(500);
                    Environment.Exit(0);
                });
            // AGENT_TEST_SESSION_EVENTS="3=SessionLock,8=SessionUnlock" fires
            // SessionSwitch reasons N s after start.
            foreach (var part in (Environment.GetEnvironmentVariable("AGENT_TEST_SESSION_EVENTS") ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries))
            {
                var kv = part.Split('=');
                if (kv.Length == 2 && int.TryParse(kv[0], out var at) && Enum.TryParse<Microsoft.Win32.SessionSwitchReason>(kv[1], out var reason))
                    _ = Task.Run(async () => { await Task.Delay(at * 1000); agent.OnSessionSwitch(reason); });
            }
#endif
            if (!cfg.Once)
            {
                agent.RecordStart();
                HealthFile.Write(cfg, state, "started"); // F3: the installer waits for this
            }

            if (cfg.Once)
                return RunOnce(cfg, state, id, policy, auth, agent);

            using var cts = new CancellationTokenSource();
            var bootstrap = Task.Run(() => ManageConnection(cfg, state, id, policy, auth, cts.Token));
            var backgroundLoop = Task.Run(() => SuperviseBackgroundLoop(agent, policy, cts.Token));
            // D4: exit with code 3 if a loop freezes, so the watchdog restarts us.
            HangMonitor.Start();
            // D1: health report every 5 min and on state changes.
            var heartbeat = new Heartbeat(cfg, state, auth, agent);
            agent.Heartbeat = heartbeat;
            _ = Task.Run(() => heartbeat.Run(cts.Token));

            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
            Application.ThreadException += (_, e) => AgentLog.Error(LogCode.WorkTrackerFailed, "work-tracker widget error", e.Exception);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var context = new AgentAppContext(cfg, state, id, policy, agent, args))
            {
                Console.CancelKeyPress += (_, e) => { e.Cancel = true; context.ExitThread(); };
                RequestExit = context.ExitFromAnyThread; // F5: restart into an update
                AgentLog.Info(LogCode.Startup, "running: capture started, enrolment and policy continue in the background");
                PerUserCleanup.RunIfPerMachine(); // PT-118
                ProcessGuard.ProtectSelfIfPerMachine(); // PT-116
                Application.Run(context);
            }

            agent.RecordAgentStop(); // C1, before the final flush so it is uploaded
            AgentLog.Info(LogCode.Shutdown, "shutting down with a final flush");
            cts.Cancel();
            backgroundLoop.GetAwaiter().GetResult();
            try { bootstrap.GetAwaiter().GetResult(); } catch (OperationCanceledException) { }
            AgentLog.Info(LogCode.Shutdown, "agent stopped");
            Updater.LaunchIfPending(args); // F5
            return 0;
        }
        catch (Exception ex)
        {
            AgentLog.Error(LogCode.Fatal, "agent stopped because of an error", ex);
            return 1;
        }
    }

    private static int RetireDevice(string[] args)
    {
        try
        {
            var cfg = Config.Load(args);
            var state = AgentState.Load(cfg.StatePath);
            if (string.IsNullOrEmpty(state.AgentToken)) { AgentLog.Info(LogCode.Enroll, "retire: not enrolled, nothing to retire"); return 0; }
            // F10: say which Windows user is uninstalling, so other users of a
            // shared PC stay monitored.
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{cfg.ServerUrl}/api/monitoring/retire")
            {
                Content = Json(JsonSerializer.Serialize(new { localAccountKey = Identity.Get().LocalAccountKey })),
            };
            req.Headers.Add("Authorization", $"Bearer {state.AgentToken}");
            using var res = AgentHttp.SendAsync(req).GetAwaiter().GetResult();
            AgentLog.Info(LogCode.Enroll, $"retire: server answered HTTP {(int)res.StatusCode}");
            return res.IsSuccessStatusCode ? 0 : 1;
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.Enroll, "retire failed (best effort)", ex); return 1; }
    }

    // --once (diagnostics): enrol and fetch policy a single time, take two
    // samples, upload, exit. Failures are reported, not retried.
    private static int RunOnce(Config cfg, AgentState state, Identity id, PolicyHolder policy, DeviceAuth auth, Agent agent)
    {
        try { EnsureEnrolled(cfg, state, id).GetAwaiter().GetResult(); }
        catch (Exception ex)
        {
            AgentLog.Error(LogCode.Fatal, "--once: enrolment failed", ex);
            return 1;
        }
        var fetched = FetchPolicy(cfg, state, auth).GetAwaiter().GetResult();
        if (fetched is not null) policy.Set(fetched);
        agent.SampleOnce();
        Thread.Sleep(2000);
        agent.SampleOnce();
        agent.Flush().GetAwaiter().GetResult();
        AgentLog.Info(LogCode.Shutdown, "done (--once)");
        return 0;
    }

    // Owns the device's relationship with the server for the life of the
    // process (A1, A2). Enrols if needed and fetches the policy, retrying with
    // backoff; then sleeps until DeviceAuth reports a problem:
    //   token rejected  -> re-enrol (at most once per 15 min) and fetch policy again
    //   device disabled -> probe /config every 15 min until it is accepted again
    //   device retired  -> stay idle
    // Never throws except on cancellation.
    internal static readonly TimeSpan PolicyRefreshInterval = DeviceAuth.Scaled(TimeSpan.FromMinutes(10));

    private static async Task ManageConnection(Config cfg, AgentState state, Identity id, PolicyHolder policy, DeviceAuth auth, CancellationToken token)
    {
        var attempt = 0;
        var policyLoaded = false;
        while (!token.IsCancellationRequested)
        {
            TimeSpan wait;
            if (auth.Mode == DeviceMode.Retired)
            {
                wait = TimeSpan.FromHours(1);
            }
            else if (string.IsNullOrEmpty(state.AgentToken) && auth.ReEnrolWait() is { } rw && rw > TimeSpan.Zero)
            {
                AgentLog.Info(LogCode.Enroll, $"re-enrol rate limit: next attempt in {rw.TotalMinutes:0.0} min");
                wait = rw;
            }
            else
            {
                var ok = false;
                try
                {
                    var needsEnrol = string.IsNullOrEmpty(state.AgentToken);
                    await EnsureEnrolled(cfg, state, id);
                    if (needsEnrol) policyLoaded = false; // new token: always re-read policy
                    // A6: fetched on every pass, i.e. every 10 minutes while healthy,
                    // so portal changes reach the PC without a sign-out. A failed
                    // refresh keeps the current policy.
                    if (!string.IsNullOrEmpty(state.AgentToken))
                    {
                        var fetched = await FetchPolicy(cfg, state, auth);
                        if (fetched is not null)
                        {
                            var before = policy.Current.Describe();
                            var after = fetched.Describe();
                            if (!policyLoaded)
                                AgentLog.Info(LogCode.Policy, $"policy applied{(attempt > 0 ? $" after {attempt + 1} attempts" : "")}: {after}");
                            else if (before != after)
                                AgentLog.Info(LogCode.Policy, $"policy changed: {after} (was: {before})");
                            if (!policyLoaded || before != after || policy.Current.Version != fetched.Version)
                            {
                                policy.Set(fetched);
                                state.LastPolicy = fetched;
                                TrySaveState(cfg, state);
                            }
                            policyLoaded = true;
                        }
                    }
                    ok = policyLoaded && !string.IsNullOrEmpty(state.AgentToken);
                }
                catch (Exception) { /* EnsureEnrolled / FetchPolicy have already logged the cause */ }

                if (ok)
                {
                    attempt = 0;
                    // Healthy: refresh the policy in 10 min (A6), or sooner if
                    // DeviceAuth wakes us. Disabled: probe again in 15 min.
                    wait = auth.Mode == DeviceMode.Disabled ? DeviceAuth.DisabledProbeInterval : PolicyRefreshInterval;
                }
                else if (auth.Mode == DeviceMode.Disabled)
                {
                    wait = DeviceAuth.DisabledProbeInterval;
                }
                else
                {
                    wait = Backoff.Delay(attempt);
                    AgentLog.Info(LogCode.Startup, $"enrolment/policy not complete, retry {attempt + 1} in {wait.TotalSeconds:0}s");
                    attempt++;
                }
            }
            await auth.WaitAsync(wait, token);
        }
    }

    // Keeps the capture loop alive (A3). Each step inside the loop is already
    // guarded; this catches anything that still escapes, logs it, waits 10 s
    // and starts the loop again. Restarts are counted for the heartbeat (D1).
    private static async Task SuperviseBackgroundLoop(Agent agent, PolicyHolder policy, CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                await RunBackgroundLoop(agent, policy, token);
                return; // normal exit: cancelled at shutdown
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception ex)
            {
                var n = AgentHealth.RecordLoopRestart(ex);
                AgentLog.Error(LogCode.LoopRestarted, $"capture loop faulted, restarting in 10s (restart {n})", ex);
                try { await Task.Delay(TimeSpan.FromSeconds(10), token); }
                catch (OperationCanceledException) { return; }
            }
        }
    }

    // A7: sampling, uploading and screenshots run as three independent loops,
    // so a slow upload (up to 60 s on a throttled link) never delays a sample.
    // The sampler keeps a fixed rhythm (next tick = previous tick + interval);
    // the uploader and screenshot loops are separate tasks. All three share the
    // thread-safe Agent (buffer and spool under locks, one upload at a time).
    private static async Task RunBackgroundLoop(Agent agent, PolicyHolder policy, CancellationToken token)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(token);
        var uploader = Task.Run(() => UploadLoop(agent, policy, stop.Token));
        var screenshots = Task.Run(() => ScreenshotLoop(agent, policy, stop.Token));
        try
        {
            await SampleLoop(agent, policy, stop.Token);
        }
        finally
        {
            stop.Cancel();
            try { await Task.WhenAll(uploader, screenshots); } catch (OperationCanceledException) { }
            // Final flush on the way out, whether cancelled or faulted.
            await GuardAsync("final upload", agent.Flush);
        }
    }

    private static async Task SampleLoop(Agent agent, PolicyHolder policy, CancellationToken token)
    {
        // D4: the sampler must tick within 3 intervals (+10 s slack).
        HangMonitor.Watch("sample", () => (3L * Math.Max(1, policy.Current.SampleIntervalSec) + 10) * 1000);
        Guard("sample", agent.SampleOnce);
        HangMonitor.Beat("sample");
        var lastHealth = DateTime.MinValue;
        var next = DateTime.UtcNow;
        while (!token.IsCancellationRequested)
        {
            var interval = TimeSpan.FromSeconds(Math.Max(1, policy.Current.SampleIntervalSec)); // re-read: policy can change (A6)
            next += interval;
            var wait = next - DateTime.UtcNow;
            if (wait < TimeSpan.Zero)
            {
                // Fell behind (PC was busy or asleep): restart the rhythm from now
                // instead of firing a burst of catch-up samples.
                next = DateTime.UtcNow;
                wait = TimeSpan.Zero;
            }
            try { await Task.Delay(wait, token); }
            catch (TaskCanceledException) { break; }

            // Disabled or retired (A2), or not monitored (A11): capture nothing.
            var paused = agent.Mode != DeviceMode.Active || agent.NotMonitored;
            if (paused) agent.DiscardCurrent();
            else if (agent.OutsideHoursPaused) agent.PauseOutsideHours(); // OH1
            else { agent.InsideOfficeHours(); Guard("sample", agent.SampleOnce); }
            HangMonitor.Beat("sample");
            // D3: the watchdog treats a health file older than 3 minutes as frozen.
            // Written while paused too: otherwise the watchdog restarts a paused
            // agent every 4 minutes (seen on a disabled device, 2 Dec 2026).
            if ((DateTime.UtcNow - lastHealth).TotalSeconds >= 30 && Environment.GetEnvironmentVariable("AGENT_TEST_NO_HEALTH") != "1")
            {
                agent.WriteHealthFile("sample");
                lastHealth = DateTime.UtcNow;
            }
        }
    }

    private static async Task UploadLoop(Agent agent, PolicyHolder policy, CancellationToken token)
    {
        // Checks every second against the CURRENT interval, so a policy that
        // arrives later (default 60 s -> company 30 s) applies straight away
        // instead of after one full old interval.
        // D4: the uploader must come back within 3 intervals plus the longest a
        // legitimate upload cycle can take on a slow network (10 batches x 60 s).
        HangMonitor.Watch("upload", () => (3L * Math.Max(1, policy.Current.UploadIntervalSec) + 10 * 60 + 60) * 1000);
        var last = DateTime.UtcNow;
        while (!token.IsCancellationRequested)
        {
            HangMonitor.Beat("upload");
            try { await Task.Delay(TimeSpan.FromSeconds(1), token); }
            catch (TaskCanceledException) { break; }
            var every = agent.NotMonitored ? Agent.NotMonitoredProbeInterval.TotalSeconds : Math.Max(1, policy.Current.UploadIntervalSec);
            if ((DateTime.UtcNow - last).TotalSeconds < every) continue;
            await GuardAsync("upload", agent.Flush);
            last = DateTime.UtcNow;
        }
    }

    private static async Task ScreenshotLoop(Agent agent, PolicyHolder policy, CancellationToken token)
    {
        var last = DateTime.MinValue; // first capture fires promptly once screenshots are on
        while (!token.IsCancellationRequested)
        {
            try { await Task.Delay(TimeSpan.FromSeconds(5), token); }
            catch (TaskCanceledException) { break; }
            var p = policy.Current;
            if (!p.CollectScreenshots || !agent.HasToken || agent.Mode != DeviceMode.Active || agent.OutsideHoursPaused) continue; // OH1
            if (!p.InScreenshotWindow(AgentClock.UtcNow)) continue; // PT-104
            if ((DateTime.UtcNow - last).TotalSeconds < p.ScreenshotIntervalSec) continue;
            last = DateTime.UtcNow;
            await GuardAsync("screenshot", agent.CaptureAndUploadScreenshot);
        }
    }

    private static void Guard(string step, Action action)
    {
        try { action(); AgentHealth.StepSucceeded(step); }
        catch (Exception ex) { LogStepError(step, ex); }
    }

    private static async Task GuardAsync(string step, Func<Task> action)
    {
        try { await action(); AgentHealth.StepSucceeded(step); }
        catch (Exception ex) { LogStepError(step, ex); }
    }

    // Logs the first failure of a step and then every 20th in a row, so a
    // persistent fault (one every 5 s) does not flood the log.
    private static void LogStepError(string step, Exception ex)
    {
        var n = AgentHealth.StepFailed(step, ex);
        if (n == 1 || n % 20 == 0)
            AgentLog.Error(LogCode.LoopError, $"{step} failed ({n} in a row), continuing", ex);
    }

    private static async Task EnsureEnrolled(Config cfg, AgentState state, Identity id)
    {
        // Re-enrol if we have no token OR the enrolment key changed — e.g. a new
        // installer re-pointed this PC to a different company. Without the key check
        // the PC would silently keep its old company's enrolment.
        // NOTE: state.EnrolledKey is null for devices enrolled before this field
        // existed — treat that as "unknown", not "changed", so upgrading the agent
        // in place doesn't force a spurious re-enrol (and duplicate device) on every
        // already-enrolled PC. We backfill it below instead.
        var haveToken = !string.IsNullOrEmpty(state.AgentToken);
        var keyChanged = haveToken && state.EnrolledKey != null
            && !string.IsNullOrEmpty(cfg.EnrollmentKey) && state.EnrolledKey != cfg.EnrollmentKey;
        if (haveToken && !keyChanged)
        {
            if (state.EnrolledKey == null && !string.IsNullOrEmpty(cfg.EnrollmentKey))
            {
                state.EnrolledKey = cfg.EnrollmentKey; // backfill so a future real change is still detected
                TrySaveState(cfg, state);
            }
            return;
        }
        if (string.IsNullOrEmpty(cfg.EnrollmentKey))
        {
            AgentLog.Error(LogCode.ConfigInvalid, "not enrolled and no enrollmentKey provided");
            throw new Exception("Not enrolled and no enrollmentKey provided");
        }
        if (keyChanged) AgentLog.Info(LogCode.Enroll, "enrolment key changed, re-enrolling this device into the new company");

        AgentLog.Info(LogCode.Enroll, state.DeviceId is null ? $"enrolling device \"{id.DeviceName}\"" : $"re-enrolling device \"{id.DeviceName}\" (previous device {state.DeviceId})");
        if (state.DeviceId is not null)
        {
            state.LastReEnrolAt = DateTime.UtcNow; // persisted, so restarts cannot bypass the 15 min limit
            TrySaveState(cfg, state);
        }
        var body = JsonSerializer.Serialize(new
        {
            enrollmentKey = cfg.EnrollmentKey,
            deviceName = id.DeviceName,
            agentVersion = AgentInfo.Version,
            // G5: after "Force re-enrol" the server gives this record back
            // instead of creating a new device. Ignored otherwise.
            previousDeviceId = state.DeviceId,
            // G3: stable id of this physical PC, so a reinstall or another
            // Windows user reuses the same device record.
            machineHash = Identity.MachineHash(),
        });
        HttpResponseMessage response;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{cfg.ServerUrl}/api/monitoring/enroll") { Content = Json(body) };
            response = await AgentHttp.SendAsync(req);
        }
        catch (Exception ex)
        {
            AgentLog.Error(LogCode.For(ex, LogCode.EnrollFailed), $"enrolment request to {cfg.ServerUrl} failed", ex);
            throw;
        }
        using var res = response;
        var text = await res.Content.ReadAsStringAsync();
        if (!res.IsSuccessStatusCode)
        {
            AgentLog.Error(LogCode.EnrollFailed, $"enrolment rejected: HTTP {(int)res.StatusCode} {AgentLog.Truncate(text)}");
            throw new Exception($"enroll failed: {(int)res.StatusCode} {AgentLog.Truncate(text)}");
        }

        using var doc = JsonDocument.Parse(text);
        // Set the token last: the capture loop treats a non-empty token as "enrolled".
        state.DeviceId = doc.RootElement.GetProperty("deviceId").GetString();
        state.EnrolledKey = cfg.EnrollmentKey; // remember which company/key this device is for
        state.Claimed = false; // a fresh enrolment hasn't redeemed a claim code yet
        state.AgentToken = doc.RootElement.GetProperty("agentToken").GetString();
        TrySaveState(cfg, state);
        AgentLog.Info(LogCode.Enroll, $"enrolled (deviceId {state.DeviceId})");
    }

    // Returns null when the policy could not be fetched, so the caller keeps
    // what it has and retries.
    private static async Task<Policy?> FetchPolicy(Config cfg, AgentState state, DeviceAuth auth)
    {
        var policy = Policy.Default();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, $"{cfg.ServerUrl}/api/monitoring/config");
            req.Headers.Add("Authorization", $"Bearer {state.AgentToken}");
            using var res = await AgentHttp.SendAsync(req);
            var text = await res.Content.ReadAsStringAsync();
            if (auth.Handle(res.StatusCode, text, "policy")) return null;
            if (!res.IsSuccessStatusCode)
            {
                AgentLog.Warn(LogCode.PolicyFetchFailed, $"policy fetch returned HTTP {(int)res.StatusCode}");
                return null;
            }
            auth.MarkAccepted();
            using var doc = JsonDocument.Parse(text);
            var p = doc.RootElement.GetProperty("policy");
            if (doc.RootElement.TryGetProperty("policyVersion", out var pv) && pv.ValueKind == JsonValueKind.String) policy.Version = pv.GetString();
            if (p.TryGetProperty("sampleIntervalSec", out var s)) policy.SampleIntervalSec = s.GetInt32();
            if (p.TryGetProperty("idleThresholdSec", out var it)) policy.IdleThresholdSec = it.GetInt32();
            if (p.TryGetProperty("uploadIntervalSec", out var u)) policy.UploadIntervalSec = u.GetInt32();
            if (p.TryGetProperty("collectWindowTitles", out var c)) policy.CollectWindowTitles = c.GetBoolean();
            if (p.TryGetProperty("maxBatchSize", out var m)) policy.MaxBatchSize = m.GetInt32();
            if (p.TryGetProperty("collectScreenshots", out var cs)) policy.CollectScreenshots = cs.GetBoolean();
            if (p.TryGetProperty("screenshotIntervalSec", out var si)) policy.ScreenshotIntervalSec = si.GetInt32();
            if (p.TryGetProperty("workTrackerEnabled", out var wt)) policy.WorkTrackerEnabled = wt.GetBoolean();
            if (p.TryGetProperty("screenshotExcludedApps", out var sea) && sea.ValueKind == JsonValueKind.Array)
                policy.ScreenshotExcludedApps = sea.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList();
            if (p.TryGetProperty("screenshotExcludedKeywords", out var sek) && sek.ValueKind == JsonValueKind.Array)
                policy.ScreenshotExcludedKeywords = sek.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList();
            if (p.TryGetProperty("showTrayIcon", out var sti) && sti.ValueKind is JsonValueKind.True or JsonValueKind.False) policy.ShowTrayIcon = sti.GetBoolean(); // A12/H5
            // OH1: outside office hours.
            if (p.TryGetProperty("outsideHours", out var oh) && oh.ValueKind == JsonValueKind.String) policy.OutsideHours = oh.GetString() ?? "OVERTIME";
            if (p.TryGetProperty("officeStart", out var os) && os.ValueKind == JsonValueKind.String) policy.OfficeStart = os.GetString() ?? policy.OfficeStart;
            if (p.TryGetProperty("officeEnd", out var oe) && oe.ValueKind == JsonValueKind.String) policy.OfficeEnd = oe.GetString() ?? policy.OfficeEnd;
            // PT-104: screenshot window (null clears it).
            if (p.TryGetProperty("screenshotStart", out var ss)) policy.ScreenshotStart = ss.ValueKind == JsonValueKind.String ? ss.GetString() : null;
            if (p.TryGetProperty("screenshotEnd", out var se)) policy.ScreenshotEnd = se.ValueKind == JsonValueKind.String ? se.GetString() : null;
            if (p.TryGetProperty("timezone", out var tzp) && tzp.ValueKind == JsonValueKind.String) policy.Timezone = tzp.GetString() ?? policy.Timezone;
            if (p.TryGetProperty("workingDays", out var wd) && wd.ValueKind == JsonValueKind.Array)
                policy.WorkingDays = wd.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.Number).Select(x => x.GetInt32()).ToList();
            if (p.TryGetProperty("debugLogging", out var dl) && dl.ValueKind is JsonValueKind.True or JsonValueKind.False) policy.DebugLogging = dl.GetBoolean();
        }
        catch (Exception ex)
        {
            AgentLog.Warn(LogCode.For(ex, LogCode.PolicyFetchFailed), "policy fetch failed", ex);
            return null;
        }
        cfg.ApplyPolicyOverride(policy);
        AgentLog.SetDebug(cfg.DebugLogging || policy.DebugLogging);
        return policy;
    }

    internal static void TrySaveState(Config cfg, AgentState state)
    {
        try { state.Save(cfg.StatePath); }
        catch (Exception ex) { AgentLog.Warn(LogCode.StateWriteFailed, $"could not save state to {cfg.StatePath}", ex); }
    }

    internal static StringContent Json(string body) => new(body, Encoding.UTF8, "application/json");
    // Kept for older call sites; new code should call AgentLog with a LogCode.
    internal static void Log(string msg) => AgentLog.Info("GENERAL", msg);
}

internal sealed class SingleInstance : IDisposable
{
    public const string MutexName = @"Local\TechlogicProductivityAgent";
    private readonly Mutex _mutex;
    private bool _owned;

    private SingleInstance(Mutex m) { _mutex = m; _owned = true; }

    // Returns null if another agent in this session holds the mutex. --once
    // (diagnostics) uses a separate name so support can run it beside a live agent.
    public static SingleInstance? TryAcquire(bool diagnostic, TimeSpan wait = default)
    {
        var m = new Mutex(false, diagnostic ? MutexName + ".Once" : MutexName);
        try
        {
            if (m.WaitOne(wait)) return new SingleInstance(m);
        }
        catch (AbandonedMutexException)
        {
            // The previous agent died without releasing it; we now own it.
            return new SingleInstance(m);
        }
        m.Dispose();
        return null;
    }

    public void Dispose()
    {
        if (_owned) { try { _mutex.ReleaseMutex(); } catch { /* released on exit anyway */ } _owned = false; }
        _mutex.Dispose();
    }
}

// Retry schedule for enrolment and policy: 15 s, 30 s, 1 min, 2 min, then
// every 5 min, each with +/-10% jitter so a site's PCs do not retry in step.
internal static class Backoff
{
    private static readonly int[] StepsSec = { 15, 30, 60, 120, 300 };

    public static TimeSpan Delay(int attempt)
    {
        var baseSec = StepsSec[Math.Min(Math.Max(attempt, 0), StepsSec.Length - 1)];
        var jitter = 1 + (Random.Shared.NextDouble() * 0.2 - 0.1);
        return TimeSpan.FromSeconds(baseSec * jitter);
    }
}

// The current policy, swapped atomically when a newer one arrives. Readers
// take Current once per use; Changed fires on the thread that called Set.
internal sealed class PolicyHolder
{
    private volatile Policy _current;
    public PolicyHolder(Policy initial) { _current = initial; }
    public Policy Current => _current;
    public event Action<Policy>? Changed;
    public void Set(Policy p) { _current = p; Changed?.Invoke(p); }
}

// Owns the UI thread for the life of the process. Shows the work-tracker
// widget once the policy enables it and the device has a token, whether that
// is at startup or later. Closing the widget for real (sign-out, shutdown)
// ends the process as before; the user's close button only hides it.
internal sealed class AgentAppContext : ApplicationContext
{
    private readonly Config _cfg;
    private readonly AgentState _state;
    private readonly Identity _id;
    private readonly Control _ui = new();
    private WorkTrackerForm? _widget;
    private readonly TrayIcon _tray; // A12

    public AgentAppContext(Config cfg, AgentState state, Identity id, PolicyHolder policy, Agent agent, string[] args)
    {
        _cfg = cfg; _state = state; _id = id;
        _ui.CreateControl(); // window handle on this (UI) thread, used to marshal from background threads
        _ = _ui.Handle;
        _policyCurrent = () => policy.Current;
        _tray = new TrayIcon(() => agent, policy, ShowWidget, args);
        policy.Changed += p => { try { _ui.BeginInvoke(() => _tray.ApplyPolicy(p)); } catch { /* shutting down */ } };
        policy.Changed += p =>
        {
            try { _ui.BeginInvoke(() => Apply(p)); }
            catch (Exception ex) { AgentLog.Warn(LogCode.WorkTrackerFailed, "could not apply policy to the UI", ex); }
        };
        Apply(policy.Current);
    }

    // A6: open or close the widget whenever the policy changes. Closing it never
    // ends the agent (capture keeps running without the widget).
    private void Apply(Policy p)
    {
        if (!p.WorkTrackerEnabled)
        {
            if (_widget is { } w && !_closingWidget)
            {
                _closingWidget = true;
                AgentLog.Info(LogCode.Startup, "work tracker disabled by policy: stopping running tasks and closing the widget");
                _ = CloseWidget(w);
            }
            return;
        }
        if (_widget is not null) return;
        if (string.IsNullOrEmpty(_state.AgentToken)) return; // shown when the token arrives with the next policy
        AgentLog.Info(LogCode.Startup, "showing work-tracker widget");
        var widget = new WorkTrackerForm(_cfg, _state, _id);
        widget.FormClosed += (_, __) => { if (ReferenceEquals(_widget, widget)) _widget = null; };
        _widget = widget;
        widget.Show();
    }

    private bool _closingWidget;

    // F5: called from the heartbeat thread when an update is ready.
    public void ExitFromAnyThread()
    {
        try { _ui.BeginInvoke(ExitThread); } catch { /* already closing */ }
    }

    // A12: the tray icon reopens the widget the user closed (it was only
    // hidden, so running tasks are intact), or creates it if it never opened.
    private void ShowWidget()
    {
        if (_widget is { IsDisposed: false } w)
        {
            w.Show();
            if (w.WindowState == FormWindowState.Minimized) w.WindowState = FormWindowState.Normal;
            w.Activate();
            return;
        }
        Apply(_policyCurrent());
    }

    private Func<Policy> _policyCurrent = () => Policy.Default();

    private async Task CloseWidget(WorkTrackerForm w)
    {
        try
        {
            var stopped = await w.StopAllAndClose();
            AgentLog.Info(LogCode.Startup, $"widget closed, {stopped} running task(s) stopped and saved");
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.WorkTrackerFailed, "could not close the widget cleanly", ex); }
        finally { _closingWidget = false; }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _tray.Dispose(); _widget?.Dispose(); _ui.Dispose(); }
        base.Dispose(disposing);
    }
}

// ── The capture + upload engine ──────────────────────────────────────────────
internal sealed class Agent
{
    private readonly Config _cfg;
    private readonly AgentState _state;
    private readonly Identity _id;
    private readonly PolicyHolder _policy;
    private readonly DeviceAuth _auth;
    private readonly List<Event> _buffer = new();
    private Segment? _current;
    private readonly TitleTracker _titles = new(); // B2
    // Last sample, for gap detection (B1).
    private bool _haveLastSample;
    private DateTime _lastSampleWall;
    private long _lastSampleTick, _lastSampleAwake;
    private int _lastSampleIntervalSec;
    private long _suspendedAtTicks; // UTC DateTime ticks of the last suspend, 0 = none; set from the SystemEvents thread
    private int _uploadFailures;
    private int _spoolErrors;
    // A10: the session-end handler runs on another thread. _sync guards the
    // buffer and open segment; _flushGate allows one upload at a time.
    private readonly object _sync = new();
    private readonly SemaphoreSlim _flushGate = new(1, 1);
    // C1: session events go to their own spool file the moment they happen.
    private readonly string _sessionSpool;
    private readonly List<SessionEventRecord> _sessionPending = new(); // only if the file could not be written
    private int _agentStopRecorded;
    // D1 heartbeat inputs.
    public Heartbeat? Heartbeat { get; set; }
    private volatile bool _locked, _notMonitored;
    private DateTime? _lastUploadAt;
    private volatile string? _lastScreenshotError;
    private int _spoolTruncated; // A8: events dropped because the spool hit its limit
    private int _quarantined; // A9

    public Agent(Config cfg, AgentState state, Identity id, PolicyHolder policy, DeviceAuth auth)
    {
        _cfg = cfg; _state = state; _id = id; _policy = policy; _auth = auth;
        var sp = string.IsNullOrEmpty(cfg.SpoolPath) ? "agent.spool.jsonl" : cfg.SpoolPath;
        _sessionSpool = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(sp)) ?? ".", Path.GetFileNameWithoutExtension(sp) + ".session.jsonl");
    }

    // ── Session events (C1) ──────────────────────────────────────────────────
    public void RecordSession(string type, DateTime? at = null, string? clientEventId = null)
    {
        if (Mode != DeviceMode.Active) return; // disabled/retired: capture nothing (A2)
        var e = new SessionEventRecord
        {
            clientEventId = clientEventId ?? Guid.NewGuid().ToString(),
            type = type,
            occurredAt = (at ?? AgentClock.UtcNow).ToString("O"),
        };
        try { Spool.Append(_sessionSpool, new[] { e }); }
        catch (Exception ex)
        {
            lock (_sync) _sessionPending.Add(e);
            AgentLog.Warn(LogCode.SpoolLocked, $"could not write {type} to the session spool, kept in memory", ex);
        }
        AgentLog.Info(LogCode.Session, $"{type} at {e.occurredAt}");
    }

    // AGENT_START, plus LOGIN at the real Windows sign-in time. LOGIN has a
    // stable id per sign-in, so an agent restart does not record it twice.
    public void RecordStart()
    {
        var logon = SessionInfo.LogonTimeUtc();
        if (logon is { } t)
            RecordSession(SessionType.Login, t, SessionInfo.StableId($"{_id.LocalAccountKey}|{_id.DeviceName}|LOGIN|{t.Ticks}"));
        RecordSession(SessionType.AgentStart);
    }

    public void RecordAgentStop()
    {
        if (Interlocked.Exchange(ref _agentStopRecorded, 1) == 0) RecordSession(SessionType.AgentStop);
    }

    public void OnSessionSwitch(Microsoft.Win32.SessionSwitchReason reason)
    {
        var type = reason switch
        {
            Microsoft.Win32.SessionSwitchReason.SessionLock => SessionType.Lock,
            Microsoft.Win32.SessionSwitchReason.SessionUnlock => SessionType.Unlock,
            Microsoft.Win32.SessionSwitchReason.RemoteConnect => SessionType.RemoteConnect,
            Microsoft.Win32.SessionSwitchReason.RemoteDisconnect => SessionType.RemoteDisconnect,
            Microsoft.Win32.SessionSwitchReason.SessionLogoff => SessionType.Logout,
            _ => null,
        };
        // B4: locked, or the session disconnected (RDP / fast user switching):
        // away from that moment, not after the 5 minute idle threshold.
        if (reason is Microsoft.Win32.SessionSwitchReason.SessionLock
            or Microsoft.Win32.SessionSwitchReason.RemoteDisconnect
            or Microsoft.Win32.SessionSwitchReason.ConsoleDisconnect)
            SetAway(true);
        if (reason is Microsoft.Win32.SessionSwitchReason.SessionUnlock
            or Microsoft.Win32.SessionSwitchReason.RemoteConnect
            or Microsoft.Win32.SessionSwitchReason.ConsoleConnect)
            SetAway(false);
        if (type is not null) { RecordSession(type); Heartbeat?.Wake(); }
    }

    // A9: events the server will never accept are kept in a quarantine file
    // (for support to inspect) instead of blocking the queue. Capped at 5 MB.
    private string QuarantinePath => Path.Combine(Path.GetDirectoryName(Path.GetFullPath(_cfg.SpoolPath)) ?? ".", "agent.quarantine.jsonl");

    private void Quarantine(IReadOnlyList<Event> events, string reason)
    {
        try
        {
            var path = QuarantinePath;
            if (File.Exists(path) && new FileInfo(path).Length > 5 * 1024 * 1024) File.Move(path, path + ".old", overwrite: true);
            Spool.Append(path, events.Select(e => new QuarantinedEvent { quarantinedAt = DateTime.UtcNow.ToString("O"), reason = AgentLog.Truncate(reason), ev = e }));
            _quarantined += events.Count;
            AgentLog.Warn(LogCode.EventsQuarantined, $"{events.Count} event(s) quarantined: {AgentLog.Truncate(reason)}");
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.EventsQuarantined, "could not write the quarantine file; the event is dropped", ex); }
    }

    private int QuarantinedCount()
    {
        try { return File.Exists(QuarantinePath) ? File.ReadLines(QuarantinePath).Count(l => l.Length > 0) : 0; }
        catch { return _quarantined; }
    }

    // B4: close the open activity at the lock moment and record the locked
    // time as away (idle) until unlock; the next sample after unlock starts
    // fresh.
    private void SetAway(bool away)
    {
        if (_locked == away) return;
        _locked = away;
        lock (_sync)
        {
            var now = AgentClock.UtcNow;
            CloseSegment(now);
            _titles.Reset();
            if (away) _current = new Segment(LockedProcess, null, true, now);
        }
        AgentLog.Debug(LogCode.Session, away ? "locked/disconnected: recording as away" : "unlocked: recording resumes");
    }

    public const string LockedProcess = "LOCKED";

    // A11: the server will not record this user (seat limit, removed by an
    // admin). Pause capture, say why, and probe every 15 minutes.
    public bool NotMonitored => _notMonitored;
    public static readonly TimeSpan NotMonitoredProbeInterval = DeviceAuth.Scaled(TimeSpan.FromMinutes(15));
    private volatile string? _notMonitoredReason;

    private void SetNotMonitored(bool value, string? reason)
    {
        if (value == _notMonitored && reason == _notMonitoredReason) return;
        var was = _notMonitored;
        _notMonitored = value;
        _notMonitoredReason = value ? (reason ?? "unknown") : null;
        if (value)
        {
            AgentLog.Warn(LogCode.NotMonitored, $"not_monitored: {_notMonitoredReason}. The server is not recording this user; capture paused, checking again every {NotMonitoredProbeInterval.TotalMinutes:0} min");
            lock (_sync) { _current = null; }
        }
        else if (was) AgentLog.Info(LogCode.NotMonitored, "the server accepts this user again; capture resumed");
        Heartbeat?.Wake();
    }

    public void WriteHealthFile(string reason) => HealthFile.Write(_cfg, _state, reason);

    // A12: what the tray icon shows.
    private DateTime? _offlineSince;
    public (string status, string detail) TrayStatus(DateTime nowLocal) =>
        TrayIcon.Describe(Mode, _notMonitored, HasToken, _lastUploadAt?.ToLocalTime(), _uploadFailures > 0 ? _offlineSince?.ToLocalTime() : null);

    // What the heartbeat reports (D1). Field names are the server's contract.
    public object HealthSnapshot()
    {
        var policy = _policy.Current;
        List<Event> spooled;
        try { spooled = Spool.ReadAll(_cfg.SpoolPath); } catch { spooled = new(); }
        var oldest = spooled.Count > 0 && DateTime.TryParse(spooled[0].startTime, null, System.Globalization.DateTimeStyles.RoundtripKind, out var o) ? o.ToUniversalTime().ToString("O") : null;
        var (code, message, at) = AgentHealth.LastLogged;
        string sessionState = _locked ? "locked" : (Capture.GetIdleSeconds() >= policy.IdleThresholdSec || _jiggleSuspected) ? "idle" : "active";
        return new
        {
            agentVersion = AgentInfo.Version,
            osVersion = Environment.OSVersion.VersionString,
            uptimeSec = (long)(DateTime.UtcNow - AgentHealth.StartedAt).TotalSeconds,
            processRestarts = AgentHealth.LoopRestarts,
            sessionState,
            lastUploadAt = _lastUploadAt?.ToString("O"),
            spoolCount = spooled.Count,
            spoolOldestAt = oldest,
            quarantinedCount = QuarantinedCount(), // A9
            lastErrorType = code,
            lastErrorMessage = message,
            lastErrorAt = at?.ToString("O"),
            consecutiveFailures = _uploadFailures,
            proxyDetected = AgentHttp.DescribeRoute(_cfg.ServerUrl).StartsWith("via proxy"),
            sentAt = DateTime.UtcNow.ToString("O"),
            policyVersion = policy.Version,
            widgetShown = policy.WorkTrackerEnabled,
            screenshotsEnabled = policy.CollectScreenshots,
            lastScreenshotError = _lastScreenshotError,
            notMonitored = _notMonitored,
            notMonitoredReason = _notMonitoredReason, // A11
            spoolTruncated = _spoolTruncated, // A8
            watchdogRestartsLastHour = Watchdog.RestartsLastHour(_cfg.DataDir), // D3, F7
        };
    }

    public bool HasToken => !string.IsNullOrEmpty(_state.AgentToken);
    public DeviceMode Mode => _auth.Mode;

    // Drops the open interval without recording it (used while disabled/retired).
    public void DiscardCurrent() { lock (_sync) _current = null; }

    // PT-111: jiggler detection state (sampler thread only).
    private readonly JiggleDetector _jiggle = new();
    private uint _lastInputTick;
    private volatile bool _jiggleSuspected;

    // OH1: outside office hours with "don't track": close the open interval at
    // the boundary (the time before it was inside hours) and record nothing more.
    public bool OutsideHoursPaused => _policy.Current.PausedOutsideHours(AgentClock.UtcNow);
    private bool _outsideHoursLogged;
    public void PauseOutsideHours()
    {
        lock (_sync) { if (_current is not null) { CloseSegment(AgentClock.UtcNow); _titles.Reset(); } }
        if (!_outsideHoursLogged) { AgentLog.Info(LogCode.Policy, "outside office hours: tracking paused until office hours start"); _outsideHoursLogged = true; }
    }
    public void InsideOfficeHours()
    {
        if (!_outsideHoursLogged) return;
        _outsideHoursLogged = false;
        AgentLog.Info(LogCode.Policy, "office hours: tracking resumed");
    }

    public void SampleOnce()
    {
#if DEBUG
        TestFaults.MaybeThrow("sample");
        if (Environment.GetEnvironmentVariable("AGENT_TEST_LOG_SAMPLES") == "1") AgentLog.Info("SAMPLE", "sample taken"); // A7 rhythm test
        // D4 test: AGENT_TEST_HANG_AFTER=N freezes the sampler N s after start.
        if (int.TryParse(Environment.GetEnvironmentVariable("AGENT_TEST_HANG_AFTER"), out var hangAfter) && (DateTime.UtcNow - AgentHealth.StartedAt).TotalSeconds > hangAfter)
            Thread.Sleep(Timeout.Infinite);
#endif
        var fg = Capture.GetForeground();
        var policy = _policy.Current;
        var isIdle = Capture.GetIdleSeconds() >= policy.IdleThresholdSec;
        var title = policy.CollectWindowTitles ? fg.WindowTitle : null;
        var now = AgentClock.UtcNow;
        var tick = AgentClock.TickMs;
        var awake = AgentClock.AwakeMs;

        // PT-111: input that is only a pointer wobbling in a small box counts as away.
        var lastInput = Capture.GetLastInputTick();
        var inputSinceLast = lastInput != _lastInputTick;
        _lastInputTick = lastInput;
        var jiggle = false;
        if (Capture.TryGetCursor(out var cx, out var cy))
        {
            _jiggle.Observe(now, cx, cy, inputSinceLast);
            jiggle = !isIdle && _jiggle.Suspected(now, policy.IdleThresholdSec);
        }
        if (jiggle != _jiggleSuspected)
        {
            AgentLog.Info(LogCode.Policy, jiggle ? "suspected mouse jiggler: counting as away" : "real input again: jiggler suspicion cleared");
            _jiggleSuspected = jiggle;
        }
        isIdle |= jiggle;

        lock (_sync)
        {
            Record(fg, title, isIdle, now, tick, awake, policy);
            if (jiggle && _current is { IsIdle: true }) _current.SuspectedAuto = true;
        }
    }

    private void Record((string ProcessName, string? WindowTitle) fg, string? title, bool isIdle, DateTime now, long tick, long awake, Policy policy)
    {
        CloseAcrossGap(now, tick, awake, policy);
        if (_locked)
        {
            // B4: whatever is "in front" (the lock screen, nothing) is away time.
            fg = (LockedProcess, null);
            title = null;
            isIdle = true;
        }

        if (_current is not null && (_current.ProcessName != fg.ProcessName || _current.IsIdle != isIdle))
        {
            CloseSegment(now);
            _titles.Reset();
        }
        // B2: same app, different tab/document: a new segment once the new
        // title is stable. Only when titles are collected (otherwise the
        // server could not tell the segments apart anyway).
        if (_current is not null && policy.CollectWindowTitles
            && _titles.Observe(_current.WindowTitle, _current.Start, title, now) is { } split)
        {
            CloseSegment(split.at);
            _current = new Segment(fg.ProcessName, split.title, isIdle, split.at);
        }
        _current ??= new Segment(fg.ProcessName, title, isIdle, now);
        if (_current.WindowTitle is null) _current.WindowTitle = title;

        _haveLastSample = true;
        _lastSampleIntervalSec = policy.SampleIntervalSec;
        _lastSampleWall = now;
        _lastSampleTick = tick;
        _lastSampleAwake = awake;
    }

    // B1: an open segment must never stretch across time the agent did not see.
    // Since the last sample, if the PC slept, the wall clock moved by more than
    // 2 min against the monotonic clock, or no sample ran for over 3 intervals,
    // close the segment at the last sample (or at the suspend moment) and let
    // this sample start a new one.
    private void CloseAcrossGap(DateTime now, long tick, long awake, Policy policy)
    {
        var suspendedTicks = Interlocked.Exchange(ref _suspendedAtTicks, 0);
        if (!_haveLastSample) return;

        var intervalMs = Math.Max(1, policy.SampleIntervalSec) * 1000L;
        var elapsedMs = tick - _lastSampleTick;                      // real time, includes sleep
        var sleptMs = elapsedMs - (awake - _lastSampleAwake);       // time the PC was asleep
        var clockShiftMs = (long)(now - _lastSampleWall).TotalMilliseconds - elapsedMs;

        string? reason = null;
        if (suspendedTicks != 0 || sleptMs > Math.Max(intervalMs, 30_000))
            reason = $"PC slept {sleptMs / 1000}s";
        else if (Math.Abs(clockShiftMs) > 120_000)
            reason = $"system clock changed by {clockShiftMs / 1000}s";
        else if (elapsedMs > 3 * intervalMs && elapsedMs > 60_000)
            reason = $"no sample for {elapsedMs / 1000}s";
        if (reason is null) return;

        if (_current is not null)
        {
            var end = _lastSampleWall;
            if (suspendedTicks != 0)
            {
                // The user was still here up to the suspend, which is at most one interval after the last sample.
                var suspendedAt = new DateTime(suspendedTicks, DateTimeKind.Utc);
                if (suspendedAt > end && suspendedAt <= end.AddMilliseconds(intervalMs)) end = suspendedAt;
            }
            CloseSegment(end);
        }
        AgentLog.Info(LogCode.ActivityGap, $"{reason}; open activity closed at {_lastSampleWall:HH:mm:ss}Z, nothing counted across the gap");
    }

    // Called on the SystemEvents thread: only records the moment; the capture
    // loop acts on it at the next sample after resume.
    public void OnPowerModeChanged(Microsoft.Win32.PowerModes mode)
    {
        if (mode == Microsoft.Win32.PowerModes.Suspend)
        {
            Interlocked.Exchange(ref _suspendedAtTicks, AgentClock.UtcNow.Ticks);
            AgentLog.Info(LogCode.Power, "SLEEP: PC is suspending");
            RecordSession(SessionType.Sleep);
        }
        else if (mode == Microsoft.Win32.PowerModes.Resume)
        {
            AgentLog.Info(LogCode.Power, "WAKE: PC resumed");
            RecordSession(SessionType.Wake);
        }
    }

    // End time for the open segment when uploading: now, unless the loop has
    // not sampled for a while (just resumed, clock changed), then the last sample.
    private DateTime FlushEnd()
    {
        var now = AgentClock.UtcNow;
        if (!_haveLastSample) return now;
        // Judge against the interval in effect at the last sample too: right
        // after the policy shortens it (5 s default -> 1 s), the next sample is
        // still on the old rhythm and that is not a gap.
        var limit = TimeSpan.FromSeconds(3 * Math.Max(1, Math.Max(_policy.Current.SampleIntervalSec, _lastSampleIntervalSec)));
        var since = now - _lastSampleWall;
        return since < TimeSpan.Zero || since > limit ? _lastSampleWall : now;
    }

    private void CloseSegment(DateTime end)
    {
        if (_current is null) return;
        if (end < _current.Start) end = _current.Start; // clock moved backwards
        var dur = Math.Max(1, (int)Math.Round((end - _current.Start).TotalSeconds));
        _buffer.Add(new Event
        {
            clientEventId = Guid.NewGuid().ToString(),
            processName = _current.ProcessName,
            windowTitle = _current.WindowTitle,
            startTime = _current.Start.ToString("O"),
            endTime = end.ToString("O"),
            durationSec = dur,
            isIdle = _current.IsIdle,
            suspectedAuto = _current.IsIdle && _current.SuspectedAuto,
        });
        _current = null;
    }

    // Uploads the spool plus the in-memory buffer (one batch). Safe to call from
    // the capture loop and from the shutdown handler at the same time (A10):
    // only one upload runs at once, the buffer is locked, and only the spool
    // lines that were actually uploaded are removed, so events appended
    // meanwhile are never lost. gateTimeout: how long to wait for an upload
    // already in progress (null = wait as long as it takes).
    public async Task Flush() => await Flush(null);

    public async Task<bool> Flush(TimeSpan? gateTimeout)
    {
        if (gateTimeout is { } gt) { if (!await _flushGate.WaitAsync(gt)) return false; }
        else await _flushGate.WaitAsync();
        try { return await FlushLocked(); }
        finally { _flushGate.Release(); }
    }

    // Returns true when everything taken was uploaded (or there was nothing to send).
    // A8: every event goes to the spool on disk BEFORE it is uploaded, and is
    // removed by id only when the server confirms it (accepted, or rejected as
    // invalid by G6). A crash at any point leaves unconfirmed events on disk
    // to be sent again; the server de-duplicates on clientEventId. While a
    // backlog exists, up to 10 batches go per upload cycle.
    private const int MaxBatchesPerFlush = 10;
    // A9: shrinks when the server refuses a batch as too large or malformed
    // (413/400), grows back after successes.
    private int _batchLimit = int.MaxValue;

    private async Task<bool> FlushLocked()
    {
        lock (_sync)
        {
            if (Mode == DeviceMode.Retired)
            {
                _current = null; _buffer.Clear(); _sessionPending.Clear();
                try { Spool.Clear(_sessionSpool); } catch { /* best effort */ }
                return true;
            }
            // Close the open activity for this upload and carry it straight on
            // from the same moment, so the seconds until the next sample are not
            // lost. After a gap (FlushEnd fell back to the last sample) it is not
            // carried on: the next sample starts fresh.
            var open = _current;
            var end = FlushEnd();
            CloseSegment(end);
            if (open is not null && end != _lastSampleWall)
                _current = new Segment(open.ProcessName, open.WindowTitle, open.IsIdle, end);
            TrySpoolBuffer(); // A8: on disk first; if the spool is locked they stay in memory and go up from there
            if (!HasToken || Mode == DeviceMode.Disabled)
            {
                // Not enrolled yet (A1), re-enrolling or disabled (A2): keep everything
                // on disk until the device is accepted again, then upload the backlog.
                return false;
            }
        }
        for (var i = 0; i < MaxBatchesPerFlush; i++)
        {
            var (ok, more) = await UploadOneBatch(includeSessions: i == 0);
            if (!ok) return false;
            if (!more) return true;
        }
        return true;
    }

    // One ingest call. Returns ok=false on failure (nothing removed), and
    // more=true when the spool still holds events after this batch.
    private async Task<(bool ok, bool more)> UploadOneBatch(bool includeSessions)
    {
        List<Event> pending;
        List<SessionEventRecord> sessions = new();
        int sessionFromSpool = 0, sessionFromMemory = 0, spoolTotal;
        lock (_sync)
        {
            // If the spool cannot be read (antivirus, backup), upload the
            // in-memory events this time and leave the spool for later (A3).
            TryReadSpool(out var spooled);
            spoolTotal = spooled.Count;
            var maxBatch = Math.Max(1, Math.Min(_policy.Current.MaxBatchSize, _batchLimit));
            if (includeSessions)
            {
                // C1: session events first (few, and they matter for attendance).
                List<SessionEventRecord> sessionSpooled;
                try { sessionSpooled = Spool.ReadAll<SessionEventRecord>(_sessionSpool); }
                catch (Exception ex) { sessionSpooled = new(); AgentLog.Debug(LogCode.SpoolLocked, $"could not read the session spool this time: {AgentLog.Describe(ex)}"); }
                sessionFromSpool = Math.Min(sessionSpooled.Count, maxBatch);
                sessionFromMemory = Math.Min(_sessionPending.Count, maxBatch - sessionFromSpool);
                sessions = sessionSpooled.Take(sessionFromSpool).Concat(_sessionPending.Take(sessionFromMemory)).ToList();
                maxBatch = Math.Max(0, maxBatch - sessions.Count);
            }
            pending = spooled.Take(maxBatch).ToList();
            // Events still in memory only when the spool could not be written.
            pending.AddRange(_buffer.Take(Math.Max(0, maxBatch - pending.Count)));
        }
        // A11: while not monitored, an empty upload is the probe that tells us
        // when the server accepts this user again (seat freed, re-enabled).
        if (pending.Count == 0 && sessions.Count == 0 && !_notMonitored) return (true, false);

        var employee = new Dictionary<string, object?>
        {
            ["localAccountKey"] = _id.LocalAccountKey,
            ["displayName"] = _id.DisplayName,
            ["upn"] = _id.Upn, // B7
        };
        if (!string.IsNullOrEmpty(_cfg.ClaimCode) && !_state.Claimed)
            employee["claimCode"] = _cfg.ClaimCode;

        // B6: sentAt lets the server correct the times if this PC's clock is wrong.
        var body = JsonSerializer.Serialize(new { employee, events = pending, sessionEvents = sessions, agentVersion = AgentInfo.Version, sentAt = DateTime.UtcNow.ToString("O") });
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_cfg.ServerUrl}/api/monitoring/ingest") { Content = Program.Json(body) };
            req.Headers.Add("Authorization", $"Bearer {_state.AgentToken}");
            using var res = await AgentHttp.SendAsync(req, AgentHttp.UploadTimeout);
            if (_auth.Handle(res.StatusCode, await res.Content.ReadAsStringAsync(), "ingest"))
            {
                // Refused (A2): events stay on disk for after re-enrol/re-enable,
                // unless the device was retired (then they are discarded).
                if (Mode == DeviceMode.Retired) lock (_sync) _buffer.Clear();
                return (false, false);
            }
            var code = (int)res.StatusCode;
            if (code is 413 or 400 && pending.Count > 0)
            {
                // A9: the server refuses this batch as too large or malformed.
                // Split it; a single event it still refuses is quarantined so it
                // can never block the queue behind it.
                var err = AgentLog.Truncate(await res.Content.ReadAsStringAsync());
                if (pending.Count > 1)
                {
                    _batchLimit = Math.Max(1, pending.Count / 2);
                    AgentLog.Warn(LogCode.UploadFailed, $"ingest refused a batch of {pending.Count} (HTTP {code}: {err}); retrying in batches of {_batchLimit}");
                    return (true, true);
                }
                if (code == 400)
                {
                    lock (_sync)
                    {
                        Quarantine(pending, $"HTTP 400: {err}");
                        var ids = new HashSet<string>(pending.Select(e => e.clientEventId));
                        _buffer.RemoveAll(e => ids.Contains(e.clientEventId));
                        try { Spool.RemoveIds(_cfg.SpoolPath, ids); } catch (Exception ex) { AgentLog.Warn(LogCode.SpoolLocked, "could not remove a quarantined event from the spool", ex); }
                    }
                    return (true, true);
                }
            }
            if (!res.IsSuccessStatusCode)
            {
                var err = AgentLog.Truncate(await res.Content.ReadAsStringAsync());
                AgentLog.Warn(LogCode.UploadFailed, $"ingest returned HTTP {code}: {err}");
                throw new Exception($"ingest failed: {code} {err}");
            }

            _auth.MarkAccepted();
            if (_batchLimit != int.MaxValue) _batchLimit = _batchLimit >= _policy.Current.MaxBatchSize / 2 ? int.MaxValue : _batchLimit * 2;
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());
            var root = doc.RootElement;
            var done = ConfirmedIds(root, pending, Quarantine);
            var accepted = root.TryGetProperty("acceptedEvents", out var a) ? a.GetInt32() : pending.Count;
            SetNotMonitored(root.TryGetProperty("notMonitored", out var nm) && nm.ValueKind == JsonValueKind.True,
                root.TryGetProperty("notMonitoredReason", out var nmr) && nmr.ValueKind == JsonValueKind.String ? nmr.GetString() : null);
            _lastUploadAt = DateTime.UtcNow;
            if (_uploadFailures > 0) Heartbeat?.Wake(); // recovered

            if (sessions.Count > 0)
            {
                // Rejected session events (C2) are not retried: they would be rejected again.
                if (root.TryGetProperty("rejectedSessionEvents", out var rej) && rej.ValueKind == JsonValueKind.Array && rej.GetArrayLength() > 0)
                    AgentLog.Warn(LogCode.UploadFailed, $"server rejected {rej.GetArrayLength()} session event(s): {AgentLog.Truncate(rej.ToString())}");
                lock (_sync) _sessionPending.RemoveRange(0, Math.Min(sessionFromMemory, _sessionPending.Count));
                if (sessionFromSpool > 0)
                {
                    try { Spool.RemoveFirst<SessionEventRecord>(_sessionSpool, sessionFromSpool); }
                    catch (Exception ex) { AgentLog.Warn(LogCode.SpoolLocked, "uploaded, but could not trim the session spool; events will be re-sent and de-duplicated", ex); }
                }
            }
            lock (_sync)
            {
                _buffer.RemoveAll(e => done.Contains(e.clientEventId));
                // A failed removal only means some events are sent again; the
                // server de-duplicates on clientEventId.
                try { Spool.RemoveIds(_cfg.SpoolPath, done); }
                catch (Exception ex) { AgentLog.Warn(LogCode.SpoolLocked, "uploaded, but could not update the spool; events will be re-sent and de-duplicated", ex); }
            }
            if (!string.IsNullOrEmpty(_cfg.ClaimCode) && !_state.Claimed) { _state.Claimed = true; Program.TrySaveState(_cfg, _state); }
            if (_uploadFailures > 0)
                AgentLog.Info(LogCode.Upload, $"upload recovered after {_uploadFailures} failed attempt(s); uploaded {accepted} event(s)");
            else
                AgentLog.Debug(LogCode.Upload, $"uploaded {accepted} event(s)");
            _uploadFailures = 0;
            var stillQueued = spoolTotal - Math.Min(spoolTotal, done.Count);
            return (true, stillQueued > 0 && done.Count > 0);
        }
        catch (Exception ex)
        {
            _uploadFailures++;
            if (_uploadFailures == 1) { Heartbeat?.Wake(); _offlineSince = DateTime.UtcNow; } // started failing
            // Log the first failure and then every 10th, so a long outage does not flood the log.
            if (_uploadFailures == 1 || _uploadFailures % 10 == 0)
                AgentLog.Warn(LogCode.For(ex, LogCode.Offline), $"upload failed (attempt {_uploadFailures}), {pending.Count} event(s) kept on disk for retry", ex);
            return (false, false);
        }
    }

    // Ids the server is finished with: accepted, plus rejected as invalid (G6),
    // which would be rejected again. Older servers send only a count: then a
    // success means the whole batch was taken.
    internal static HashSet<string> ConfirmedIds(JsonElement root, IReadOnlyList<Event> sent, Action<IReadOnlyList<Event>, string>? quarantine = null)
    {
        var ids = new HashSet<string>();
        var hasLists = false;
        if (root.TryGetProperty("accepted", out var acc) && acc.ValueKind == JsonValueKind.Array)
        {
            hasLists = true;
            foreach (var x in acc.EnumerateArray()) if (x.ValueKind == JsonValueKind.String) ids.Add(x.GetString()!);
        }
        if (root.TryGetProperty("rejected", out var rej) && rej.ValueKind == JsonValueKind.Array)
        {
            hasLists = true;
            var n = 0;
            var byId = sent.GroupBy(e => e.clientEventId).ToDictionary(g => g.Key, g => g.First());
            foreach (var x in rej.EnumerateArray())
            {
                if (x.TryGetProperty("id", out var id) && id.ValueKind == JsonValueKind.String)
                {
                    var key = id.GetString()!;
                    ids.Add(key);
                    n++;
                    var reason = x.TryGetProperty("reason", out var r) && r.ValueKind == JsonValueKind.String ? r.GetString()! : "rejected";
                    if (quarantine is not null && byId.TryGetValue(key, out var ev)) quarantine(new[] { ev }, reason);
                }
            }
            if (n > 0) AgentLog.Warn(LogCode.EventsRejected, $"server rejected {n} event(s) as invalid; moved to quarantine: {AgentLog.Truncate(rej.ToString())}");
        }
        if (!hasLists) foreach (var e in sent) ids.Add(e.clientEventId);
        return ids;
    }

    // A10: Windows is ending the session (sign-out, shutdown, restart). Close
    // the open activity and write everything to the spool first (fast, local),
    // then try to upload for up to 3 s. Whatever does not make it is uploaded
    // at the next sign-in. Called on the SystemEvents thread.
    public void SaveForSessionEnd(string reason)
    {
        var sw = System.Diagnostics.Stopwatch.StartNew();
        int saved;
        lock (_sync)
        {
            CloseSegment(FlushEnd());
            saved = _buffer.Count;
            TrySpoolBuffer();
        }
        AgentLog.Info(LogCode.Shutdown, $"{reason}: {saved} event(s) saved to the spool, uploading for up to 3 s");
        if (!HasToken || Mode != DeviceMode.Active) return;
        try
        {
            var upload = Flush(TimeSpan.FromSeconds(1));
            var done = upload.Wait(TimeSpan.FromSeconds(3) - sw.Elapsed > TimeSpan.Zero ? TimeSpan.FromSeconds(3) - sw.Elapsed : TimeSpan.Zero);
            AgentLog.Info(LogCode.Shutdown, done && upload.Result ? $"{reason}: upload finished in {sw.ElapsedMilliseconds} ms" : $"{reason}: upload not finished, the spool is uploaded at next sign-in");
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.Shutdown, $"{reason}: upload failed, the spool is uploaded at next sign-in", ex); }
    }

    // Moves the in-memory buffer to the spool. If the spool cannot be written
    // (locked, disk full) the events stay in memory and are retried next flush.
    private bool TrySpoolBuffer()
    {
        if (_buffer.Count == 0) return true;
        try
        {
            Spool.Append(_cfg.SpoolPath, _buffer);
            _buffer.Clear();
            _spoolErrors = 0;
            // A8: 50 MB or 14 days, oldest dropped first.
            var dropped = Spool.EnforceLimits(_cfg.SpoolPath, Spool.MaxBytes, Spool.MaxAge);
            if (dropped > 0)
            {
                _spoolTruncated += dropped;
                AgentLog.Warn(LogCode.SpoolTruncated, $"offline spool over its limit ({Spool.MaxBytes / 1024 / 1024} MB or {Spool.MaxAge.TotalDays:0} days): dropped the {dropped} oldest event(s)");
            }
            return true;
        }
        catch (Exception ex)
        {
            if (++_spoolErrors == 1 || _spoolErrors % 20 == 0)
                AgentLog.Warn(LogCode.SpoolLocked, $"could not write the spool, keeping {_buffer.Count} event(s) in memory", ex);
            return false;
        }
    }

    private bool TryReadSpool(out List<Event> events)
    {
        try
        {
            events = Spool.ReadAll(_cfg.SpoolPath);
            return true;
        }
        catch (Exception ex)
        {
            if (++_spoolErrors == 1 || _spoolErrors % 20 == 0)
                AgentLog.Warn(LogCode.SpoolLocked, "could not read the spool, uploading in-memory events only", ex);
            events = new List<Event>();
            return false;
        }
    }

    // One periodic desktop capture. Best-effort: unlike activity events this is
    // never spooled/retried on failure (no point caching a stale screenshot, and
    // it avoids ever accumulating captured images on disk) — it just tries again
    // at the next interval.
    public async Task CaptureAndUploadScreenshot()
    {
        // H6: skip this capture while an excluded app or window is in front
        // (checked on the real title even when titles are not collected).
        var fg = Capture.GetForeground();
        if (_policy.Current.ExcludesFromScreenshot(fg.ProcessName, fg.WindowTitle))
        {
            AgentLog.Debug(LogCode.Screenshot, "screenshot skipped: an excluded app or window is in front");
            return;
        }
        var jpeg = Capture.CaptureScreenJpeg();
        if (jpeg is null) return;

        var employee = new Dictionary<string, object?>
        {
            ["localAccountKey"] = _id.LocalAccountKey,
            ["displayName"] = _id.DisplayName,
            ["upn"] = _id.Upn, // B7
        };
        var body = JsonSerializer.Serialize(new
        {
            employee,
            capturedAt = DateTime.UtcNow.ToString("O"),
            imageBase64 = Convert.ToBase64String(jpeg),
        });
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_cfg.ServerUrl}/api/monitoring/screenshot") { Content = Program.Json(body) };
            req.Headers.Add("Authorization", $"Bearer {_state.AgentToken}");
            using var res = await AgentHttp.SendAsync(req, AgentHttp.UploadTimeout);
            var text = await res.Content.ReadAsStringAsync();
            if (_auth.Handle(res.StatusCode, text, "screenshot")) return;
            if (!res.IsSuccessStatusCode)
            {
                _lastScreenshotError = LogCode.ScreenshotUploadFailed;
                AgentLog.Warn(LogCode.ScreenshotUploadFailed, $"screenshot upload returned HTTP {(int)res.StatusCode}: {AgentLog.Truncate(text)}");
            }
            else _lastScreenshotError = null;
        }
        catch (Exception ex)
        {
            _lastScreenshotError = LogCode.For(ex, LogCode.ScreenshotUploadFailed);
            AgentLog.Warn(LogCode.For(ex, LogCode.ScreenshotUploadFailed), "screenshot upload failed", ex);
        }
    }
}

internal sealed class Segment
{
    public string ProcessName { get; }
    public string? WindowTitle { get; set; }
    public bool IsIdle { get; }
    public DateTime Start { get; }
    public bool SuspectedAuto { get; set; } // PT-111: idle because of a suspected mouse jiggler
    public Segment(string p, string? t, bool idle, DateTime start) { ProcessName = p; WindowTitle = t; IsIdle = idle; Start = start; }
}

internal sealed class Event
{
    public string clientEventId { get; set; } = "";
    public string processName { get; set; } = "";
    public string? windowTitle { get; set; }
    public string startTime { get; set; } = "";
    public string endTime { get; set; } = "";
    public int durationSec { get; set; }
    public bool isIdle { get; set; }
    public bool suspectedAuto { get; set; } // PT-111
}

// ── Identity: the Windows user SID (immutable across renames) ─────────────────
internal sealed record Identity(string LocalAccountKey, string DisplayName, string DeviceName, string? Upn = null)
{
    public static Identity Get()
    {
        string sid;
        try { sid = WindowsIdentity.GetCurrent().User?.Value ?? Environment.UserName; }
        catch { sid = Environment.UserName; }
        // B7: the real full name and UPN on domain / Entra-joined PCs; the
        // Windows username on local accounts.
        var full = UserNameEx(NameDisplay);
        var upn = UserNameEx(NameUserPrincipal);
        var display = !string.IsNullOrWhiteSpace(full) ? full! : string.IsNullOrWhiteSpace(Environment.UserName) ? sid : Environment.UserName;
        return new Identity(sid, display, Environment.MachineName, string.IsNullOrWhiteSpace(upn) ? null : upn);
    }

    private const int NameDisplay = 3, NameUserPrincipal = 8;
    [DllImport("secur32.dll", CharSet = CharSet.Unicode)] private static extern bool GetUserNameEx(int format, StringBuilder name, ref uint size);

    private static string? UserNameEx(int format)
    {
        try
        {
            uint size = 512;
            var sb = new StringBuilder((int)size);
            return GetUserNameEx(format, sb, ref size) && sb.Length > 0 ? sb.ToString() : null;
        }
        catch { return null; }
    }

    // G3: sha256 of the Windows MachineGuid (stable across reinstalls and
    // users; the GUID itself never leaves the PC). Null if unreadable.
    public static string? MachineHash()
    {
        try
        {
            using var key = Microsoft.Win32.RegistryKey.OpenBaseKey(Microsoft.Win32.RegistryHive.LocalMachine, Microsoft.Win32.RegistryView.Registry64)
                .OpenSubKey(@"SOFTWARE\Microsoft\Cryptography");
            if (key?.GetValue("MachineGuid") is not string guid || guid.Length == 0) return null;
            var bytes = System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes("techlogic-productivity|" + guid.ToLowerInvariant()));
            return Convert.ToHexString(bytes).ToLowerInvariant();
        }
        catch { return null; }
    }
}

// ── Capture: Win32 foreground window + idle time ─────────────────────────────
internal static class Capture
{
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }

    public static (string ProcessName, string? WindowTitle) GetForeground()
    {
#if DEBUG
        if (TestForeground() is { } fake) return fake;
#endif
        try
        {
            var hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero) return ("unknown", null);

            var sb = new StringBuilder(512);
            GetWindowText(hwnd, sb, sb.Capacity);
            var title = sb.Length > 0 ? sb.ToString() : null;

            return (ProcessForWindow(hwnd), title);
        }
        catch { return ("unknown", null); }
    }

    // B5: the real app behind a window. Store (UWP) apps are drawn inside
    // ApplicationFrameHost.exe; the app's own CoreWindow is a child owned by
    // the real process (CalculatorApp.exe, Photos.exe), so use that.
    internal static string ProcessForWindow(IntPtr hwnd)
    {
        GetWindowThreadProcessId(hwnd, out var pid);
        var name = ProcessName(pid);
        if (name == "APPLICATIONFRAMEHOST.EXE")
        {
            uint hosted = 0;
            EnumChildWindows(hwnd, (child, _) =>
            {
                GetWindowThreadProcessId(child, out var cpid);
                if (cpid != 0 && cpid != pid) { hosted = cpid; return false; }
                return true;
            }, IntPtr.Zero);
            if (hosted != 0) name = ProcessName(hosted);
        }
        return name;
    }

    // Process name as NAME.EXE; falls back to QueryFullProcessImageName when
    // Process.GetProcessById cannot open the process (protected or elevated).
    private static string ProcessName(uint pid)
    {
        if (pid == 0) return "unknown";
        try { return Process.GetProcessById((int)pid).ProcessName.ToUpperInvariant() + ".EXE"; }
        catch { /* fall back below */ }
        var h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (h == IntPtr.Zero) return "unknown";
        try
        {
            var sb = new StringBuilder(1024);
            var size = sb.Capacity;
            return QueryFullProcessImageName(h, 0, sb, ref size) ? Path.GetFileName(sb.ToString()).ToUpperInvariant() : "unknown";
        }
        finally { CloseHandle(h); }
    }

    private delegate bool EnumChildProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumChildProc callback, IntPtr lParam);
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageName(IntPtr process, int flags, StringBuilder name, ref int size);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

#if DEBUG
    // Debug builds only. AGENT_TEST_FOREGROUND="CHROME.EXE|0=Work - Chrome;12=YouTube - Chrome"
    // fakes the foreground window from N s after start; "{tick}" in a title is
    // replaced by the elapsed seconds (a title that changes every second).
    private static readonly System.Diagnostics.Stopwatch TestSince = System.Diagnostics.Stopwatch.StartNew();
    private static (string, string?)? TestForeground()
    {
        var spec = Environment.GetEnvironmentVariable("AGENT_TEST_FOREGROUND");
        if (string.IsNullOrEmpty(spec)) return null;
        var bar = spec.IndexOf('|');
        var proc = spec[..bar];
        string? title = null;
        var t = TestSince.Elapsed.TotalSeconds;
        foreach (var part in spec[(bar + 1)..].Split(';'))
        {
            var eq = part.IndexOf('=');
            if (eq > 0 && double.TryParse(part[..eq], System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var at) && t >= at)
                title = part[(eq + 1)..];
        }
        return (proc, title?.Replace("{tick}", ((int)t).ToString()));
    }
#endif

    // PT-111: tick of the last keyboard/mouse input, and the pointer position.
    public static uint GetLastInputTick()
    {
        try
        {
            var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
            return GetLastInputInfo(ref lii) ? lii.dwTime : 0;
        }
        catch { return 0; }
    }

    [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out POINT p);
    public static bool TryGetCursor(out int x, out int y)
    {
        x = y = 0;
        try { if (!GetCursorPos(out var p)) return false; x = p.X; y = p.Y; return true; }
        catch { return false; }
    }

    public static int GetIdleSeconds()
    {
        try
        {
            var lii = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf<LASTINPUTINFO>() };
            if (!GetLastInputInfo(ref lii)) return 0;
            var idleMs = (uint)Environment.TickCount - lii.dwTime;
            return (int)(idleMs / 1000);
        }
        catch { return 0; }
    }

    private const int SM_XVIRTUALSCREEN = 76;
    private const int SM_YVIRTUALSCREEN = 77;
    private const int SM_CXVIRTUALSCREEN = 78;
    private const int SM_CYVIRTUALSCREEN = 79;
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDpiAwarenessContext();
    [DllImport("user32.dll")] private static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
    [DllImport("user32.dll")] private static extern int GetAwarenessFromDpiAwarenessContext(IntPtr ctx);
    private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new(-4);
    private static bool _warnedPartialCapture;

    public static string DpiAwareness()
    {
        try
        {
            var ctx = GetThreadDpiAwarenessContext();
            if (AreDpiAwarenessContextsEqual(ctx, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) return "PerMonitorV2";
            return GetAwarenessFromDpiAwarenessContext(ctx) switch { 0 => "Unaware", 1 => "SystemAware", 2 => "PerMonitor", var n => $"unknown({n})" };
        }
        catch (Exception ex) { return $"unknown ({ex.GetType().Name})"; }
    }

    // Physical bounds of all monitors (B3). Correct only when the process is
    // per-monitor DPI aware, which Main guarantees.
    private static Rectangle MonitorUnion()
    {
        var screens = Screen.AllScreens;
        if (screens.Length == 0) return Rectangle.Empty;
        var r = screens[0].Bounds;
        foreach (var sc in screens.Skip(1)) r = Rectangle.Union(r, sc.Bounds);
        return r;
    }

    public static string DescribeDisplays()
    {
        try
        {
            var screens = Screen.AllScreens;
            var list = string.Join("; ", screens.Select(sc => $"{sc.Bounds.Width}x{sc.Bounds.Height} at {sc.Bounds.X},{sc.Bounds.Y}{(sc.Primary ? " primary" : "")}"));
            return $"{screens.Length} monitor(s) [{list}], DPI awareness {DpiAwareness()}";
        }
        catch (Exception ex) { return $"unknown ({ex.GetType().Name})"; }
    }

    // Captures the full virtual desktop (all monitors), downscaled + JPEG-encoded
    // to keep uploads small. Returns null on any failure (e.g. no desktop session,
    // locked workstation) — screenshots are best-effort, never worth crashing over.
    public static byte[]? CaptureScreenJpeg(int jpegQuality = 72, int maxWidth = 2560)
    {
        try
        {
            // Per-monitor aware (B3): the virtual screen is in physical pixels and
            // covers every monitor at its own scaling, so one copy of it is the
            // same as capturing each monitor and stitching them.
            var x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            var y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            var w = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            var h = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (w <= 0 || h <= 0) return null;
            var union = MonitorUnion();
            if (!union.IsEmpty && (union.Width > w || union.Height > h))
            {
                // Should not happen; if it does, capture what the monitors report.
                if (!_warnedPartialCapture)
                {
                    _warnedPartialCapture = true;
                    AgentLog.Warn(LogCode.ScreenshotCaptureFailed, $"virtual screen {w}x{h} is smaller than the monitors {union.Width}x{union.Height} (DPI awareness {DpiAwareness()}); using monitor bounds");
                }
                (x, y, w, h) = (union.X, union.Y, union.Width, union.Height);
            }
            AgentLog.Debug(LogCode.Screenshot, $"capturing {w}x{h} at {x},{y}");

            using var full = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (var g = Graphics.FromImage(full))
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);

            Bitmap? resized = null;
            var toEncode = full;
            if (w > maxWidth)
            {
                var newH = (int)((long)h * maxWidth / w);
                // new Bitmap(src, size) uses low-quality scaling that smears small text;
                // bicubic keeps UI text legible after the downscale.
                resized = new Bitmap(maxWidth, Math.Max(1, newH), PixelFormat.Format24bppRgb);
                using (var rg = Graphics.FromImage(resized))
                {
                    rg.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    rg.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighQuality;
                    rg.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                    rg.DrawImage(full, 0, 0, maxWidth, resized.Height);
                }
                toEncode = resized;
            }
            try
            {
                var jpegCodec = ImageCodecInfo.GetImageEncoders().First(c => c.FormatID == ImageFormat.Jpeg.Guid);
                using var eps = new EncoderParameters(1);
                eps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)jpegQuality);
                using var ms = new MemoryStream();
                toEncode.Save(ms, jpegCodec, eps);
                return ms.ToArray();
            }
            finally { resized?.Dispose(); }
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.ScreenshotCaptureFailed, "screenshot capture failed", ex); return null; }
    }
}
