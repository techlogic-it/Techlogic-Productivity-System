using System.Net;
using System.Text.Json;

namespace ProductivityAgent;

internal enum DeviceMode { Active, Disabled, Retired }

// Reacts to the server refusing this device (story A2), using the codes from
// docs/agent-auth-errors.md (story G4):
//   401 token_invalid   -> forget the token and re-enrol with the saved key
//   403 device_disabled -> pause capture and uploads, probe every 15 min, resume when re-enabled
//   410 device_retired  -> stop for good: clear the spool, stay idle until reinstalled
// Older servers send no code, so the HTTP status is the fallback.
internal sealed class DeviceAuth
{
    public static readonly TimeSpan DisabledProbeInterval = Scaled(TimeSpan.FromMinutes(15));
    public static readonly TimeSpan MinReEnrolInterval = Scaled(TimeSpan.FromMinutes(15));

    // Debug builds only: AGENT_TEST_TIME_SCALE=0.01 shrinks these waits for tests.
    internal static TimeSpan Scaled(TimeSpan t)
    {
#if DEBUG
        if (double.TryParse(Environment.GetEnvironmentVariable("AGENT_TEST_TIME_SCALE"), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var f) && f > 0)
            return TimeSpan.FromMilliseconds(t.TotalMilliseconds * f);
#endif
        return t;
    }

    private readonly Config _cfg;
    private readonly AgentState _state;
    private readonly SemaphoreSlim _wake = new(0);
    private volatile bool _disabled;

    public DeviceAuth(Config cfg, AgentState state) { _cfg = cfg; _state = state; }

    public DeviceMode Mode => _state.Retired ? DeviceMode.Retired : _disabled ? DeviceMode.Disabled : DeviceMode.Active;

    public static string? CodeFor(HttpStatusCode status, string? body)
    {
        var s = (int)status;
        if (s is not (401 or 403 or 410)) return null;
        try
        {
            if (!string.IsNullOrWhiteSpace(body))
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String)
                {
                    var code = c.GetString();
                    if (code is "token_invalid" or "device_disabled" or "device_retired") return code;
                }
            }
        }
        catch (JsonException) { /* not JSON: fall back to the status */ }
        return s switch { 401 => "token_invalid", 410 => "device_retired", _ => "device_disabled" };
    }

    // Returns true when the response was an auth refusal (and has been acted on),
    // so the caller should stop processing it as an ordinary failure.
    public bool Handle(HttpStatusCode status, string? body, string endpoint)
    {
        var code = CodeFor(status, body);
        if (code is null) return false;

        switch (code)
        {
            case "token_invalid":
                if (!string.IsNullOrEmpty(_state.AgentToken))
                {
                    AgentLog.Error(LogCode.TokenRejected, $"{endpoint}: token rejected (HTTP {(int)status} {code}), re-enrolling with the saved key; spooled events are kept");
                    AgentHealth.StepFailed("auth", new UnauthorizedAccessException(code));
                    _state.AgentToken = null;
                    Program.TrySaveState(_cfg, _state);
                    _wake.Release();
                }
                break;

            case "device_disabled":
                if (!_disabled)
                {
                    _disabled = true;
                    AgentLog.Warn(LogCode.DeviceDisabled, $"{endpoint}: device disabled by an admin (HTTP {(int)status}); capture paused, checking again every {DisabledProbeInterval.TotalMinutes:0} min");
                    _wake.Release();
                }
                break;

            case "device_retired":
                if (!_state.Retired)
                {
                    AgentLog.Warn(LogCode.DeviceRetired, $"{endpoint}: device retired (HTTP {(int)status}); stopping capture and clearing the spool until reinstalled");
                    _state.Retired = true;
                    Program.TrySaveState(_cfg, _state);
                    try { Spool.Clear(_cfg.SpoolPath); }
                    catch (Exception ex) { AgentLog.Warn(LogCode.SpoolLocked, "could not delete the spool after retirement", ex); }
                    _wake.Release();
                }
                break;
        }
        return true;
    }

    // Called after any authenticated request succeeds.
    public void MarkAccepted()
    {
        if (!_disabled) return;
        _disabled = false;
        AgentLog.Info(LogCode.DeviceDisabled, "device re-enabled, capture and uploads resumed");
        _wake.Release();
    }

    // D1: the heartbeat says the policy changed; fetch it now.
    public void RequestRefresh() => _wake.Release();

    // Wakes early when Handle or MarkAccepted changes something.
    public async Task WaitAsync(TimeSpan timeout, CancellationToken token)
    {
        try { await _wake.WaitAsync(timeout, token); }
        catch (OperationCanceledException) { }
    }

    // How long until a re-enrol is allowed (A2: at most one per 15 min, so a
    // revoked key cannot create devices in a loop). Zero for a first enrolment.
    public TimeSpan ReEnrolWait()
    {
        if (_state.DeviceId is null || _state.LastReEnrolAt is not DateTime last) return TimeSpan.Zero;
        var wait = last + MinReEnrolInterval - DateTime.UtcNow;
        return wait > TimeSpan.Zero ? wait : TimeSpan.Zero;
    }
}
