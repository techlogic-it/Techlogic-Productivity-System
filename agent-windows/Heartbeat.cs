using System.Net;
using System.Text.Json;

namespace ProductivityAgent;

// Story D1: reports the agent's health every 5 minutes, and straight away
// on a state change (lock, unlock, sign-out, upload failing or recovering).
// It is a small request separate from activity uploads, so it still tells
// the server what is wrong when uploads fail. The response is the control
// channel: refresh policy now, device re-enabled, (later) diagnostics and
// updates.
internal sealed class Heartbeat
{
    public static readonly TimeSpan Interval = DeviceAuth.Scaled(TimeSpan.FromMinutes(5));
    private static readonly TimeSpan MinGap = DeviceAuth.Scaled(TimeSpan.FromSeconds(30));

    private readonly Config _cfg;
    private readonly AgentState _state;
    private readonly DeviceAuth _auth;
    private readonly Agent _agent;
    private readonly SemaphoreSlim _wake = new(0);
    private DateTime _lastSent = DateTime.MinValue;
    private int _failures;

    public Heartbeat(Config cfg, AgentState state, DeviceAuth auth, Agent agent)
    { _cfg = cfg; _state = state; _auth = auth; _agent = agent; }

    // Ask for an early heartbeat (state changed). Cheap and thread-safe.
    public void Wake() { if (_wake.CurrentCount == 0) _wake.Release(); }

    public async Task Run(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try { await _wake.WaitAsync(Interval, token); }
            catch (OperationCanceledException) { return; }

            // A burst of state changes sends one heartbeat, not ten.
            var since = DateTime.UtcNow - _lastSent;
            if (since < MinGap)
            {
                try { await Task.Delay(MinGap - since, token); } catch (OperationCanceledException) { return; }
            }
            await SendOnce();
        }
    }

    public async Task SendOnce()
    {
        if (string.IsNullOrEmpty(_state.AgentToken) || _auth.Mode == DeviceMode.Retired) return;
        _lastSent = DateTime.UtcNow;
        try
        {
            var node = JsonSerializer.SerializeToNode(_agent.HealthSnapshot())!.AsObject();
            // F5: tell the server about an update that rolled back or was refused.
            var (rolledBack, refused) = Updater.Pending(_cfg);
            if (rolledBack is not null) node["updateRolledBack"] = rolledBack;
            if (refused is not null) node["updateRefused"] = JsonSerializer.SerializeToNode(refused);
            var body = node.ToJsonString();
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_cfg.ServerUrl}/api/monitoring/heartbeat") { Content = Program.Json(body) };
            req.Headers.Add("Authorization", $"Bearer {_state.AgentToken}");
            using var res = await AgentHttp.SendAsync(req);
            var text = await res.Content.ReadAsStringAsync();
            if (_auth.Handle(res.StatusCode, text, "heartbeat")) return;
            if (!res.IsSuccessStatusCode)
            {
                Failed($"HTTP {(int)res.StatusCode}", null);
                return;
            }
            if (_failures > 0) AgentLog.Info(LogCode.Heartbeat, $"heartbeat recovered after {_failures} failure(s)");
            HealthFile.Write(_cfg, _state, "heartbeat");
            _failures = 0;

            using var doc = JsonDocument.Parse(text);
            var root = doc.RootElement;
            var status = root.TryGetProperty("status", out var s) ? s.GetString() : null;
            if (status == "ACTIVE")
            {
                _auth.MarkAccepted(); // re-enabled: resume now, not at the next 15 min probe
                Updater.HeartbeatAccepted(_cfg); // F5: confirms a fresh update, clears reports
                if (root.TryGetProperty("updateAvailable", out var ua) && ua.ValueKind == JsonValueKind.Object)
                    Updater.Offer(_cfg, _state, ua, Program.RequestExit);
            }
            else if (status == "DISABLED") _auth.Handle(HttpStatusCode.Forbidden, "{\"code\":\"device_disabled\"}", "heartbeat");
            if (root.TryGetProperty("refreshPolicy", out var rp) && rp.ValueKind == JsonValueKind.True)
            {
                AgentLog.Info(LogCode.Policy, "server says the policy changed, refreshing now");
                _auth.RequestRefresh();
            }
            if (root.TryGetProperty("uploadDiagnostics", out var ud) && ud.ValueKind == JsonValueKind.True
                && Interlocked.CompareExchange(ref _uploadingDiagnostics, 1, 0) == 0)
                _ = Task.Run(UploadDiagnostics); // I4: off the heartbeat path
            AgentLog.Debug(LogCode.Heartbeat, "heartbeat sent");
        }
        catch (Exception ex) { Failed(null, ex); }
    }

    private int _uploadingDiagnostics;

    // I4: build the redacted support bundle (I3) and upload it once.
    private async Task UploadDiagnostics()
    {
        string? path = null;
        try
        {
            AgentLog.Info(LogCode.Diagnostics, "support requested diagnostics, building the bundle");
            var dir = Path.Combine(Path.GetTempPath(), "TechlogicProductivity-diag");
            path = SupportBundle.Create(Environment.GetCommandLineArgs().Skip(1).ToArray(), dir);
            var bytes = await File.ReadAllBytesAsync(path);
            using var req = new HttpRequestMessage(HttpMethod.Post, $"{_cfg.ServerUrl}/api/monitoring/diagnostics") { Content = new ByteArrayContent(bytes) };
            req.Content.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/zip");
            req.Headers.Add("Authorization", $"Bearer {_state.AgentToken}");
            using var res = await AgentHttp.SendAsync(req, AgentHttp.UploadTimeout);
            if (res.IsSuccessStatusCode) AgentLog.Info(LogCode.Diagnostics, $"diagnostics uploaded ({bytes.Length / 1024} KB)");
            else AgentLog.Warn(LogCode.Diagnostics, $"diagnostics upload returned HTTP {(int)res.StatusCode}: {AgentLog.Truncate(await res.Content.ReadAsStringAsync())}");
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.For(ex, LogCode.Diagnostics), "diagnostics upload failed; support can request it again", ex); }
        finally
        {
            if (path is not null) try { File.Delete(path); } catch { /* temp file */ }
            Interlocked.Exchange(ref _uploadingDiagnostics, 0);
        }
    }

    private void Failed(string? what, Exception? ex)
    {
        _failures++;
        if (_failures == 1 || _failures % 12 == 0) // about once an hour while failing
        {
            if (ex is not null) AgentLog.Warn(LogCode.For(ex, LogCode.Heartbeat), $"heartbeat failed ({_failures} in a row)", ex);
            else AgentLog.Warn(LogCode.Heartbeat, $"heartbeat failed: {what} ({_failures} in a row)");
        }
    }
}

// F3: a small file next to the state file that says the agent is running.
// The installer waits for it to confirm the agent really started (not
// blocked by policy, not crashed).
internal static class HealthFile
{
    public static void Write(Config cfg, AgentState state, string reason)
    {
        try
        {
            var dir = Path.GetDirectoryName(Path.GetFullPath(cfg.StatePath)) ?? ".";
            var json = JsonSerializer.Serialize(new
            {
                version = AgentInfo.Version,
                pid = Environment.ProcessId,
                startedAt = AgentHealth.StartedAt.ToString("O"),
                writtenAt = DateTime.UtcNow.ToString("O"),
                reason,
                enrolled = !string.IsNullOrEmpty(state.AgentToken),
            });
            File.WriteAllText(Path.Combine(dir, "agent.health.json"), json);
        }
        catch (Exception ex) { AgentLog.Debug(LogCode.State, $"could not write the health file: {AgentLog.Describe(ex)}"); }
    }
}
