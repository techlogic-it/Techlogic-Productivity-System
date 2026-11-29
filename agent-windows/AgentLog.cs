using System.Text;

namespace ProductivityAgent;

// Rolling file log (story I1). The agent is a WinExe, so Console output goes
// nowhere on a real PC; this log is the only evidence support has when a
// machine stops reporting.
//
//   %LOCALAPPDATA%\TechlogicProductivity\logs\agent-YYYYMMDD.log
//   (rolls to agent-YYYYMMDD.1.log, .2.log, ... at 5 MB)
//
// At most MaxFiles files of up to MaxFileBytes each are kept, so the folder
// never exceeds 25 MB. Every line carries a UTC timestamp, level, agent
// version and an error type code:
//
//   2026-11-29T10:15:02.123Z WARN  win-0.8.1 POLICY_FETCH_FAILED policy fetch failed, using defaults (HttpRequestException: ...)
//
// Never log window titles, tokens, enrolment keys or claim codes (story H3).
internal static class AgentLog
{
    public const long MaxFileBytes = 5L * 1024 * 1024;
    public const int MaxFiles = 5;

    private static readonly object Gate = new();
    private static readonly UTF8Encoding Utf8NoBom = new(false);
    private static string? _dir;
    private static bool _debug;

    public static string? Directory => _dir;
    public static bool DebugEnabled => _debug;

    // Called first thing in Main, before config is loaded, so even a broken
    // config file is logged. Falls back to the exe folder, then to no file
    // logging at all; logging must never stop the agent.
    public static void Init(string? dir = null)
    {
        var candidates = new List<string>();
        dir ??= Environment.GetEnvironmentVariable("AGENT_LOG_DIR"); // override for tests and support
        if (!string.IsNullOrEmpty(dir)) candidates.Add(dir);
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (!string.IsNullOrEmpty(local)) candidates.Add(Path.Combine(local, "TechlogicProductivity", "logs"));
        var exeDir = Path.GetDirectoryName(Environment.ProcessPath);
        if (!string.IsNullOrEmpty(exeDir)) candidates.Add(Path.Combine(exeDir, "logs"));

        foreach (var c in candidates)
        {
            try
            {
                System.IO.Directory.CreateDirectory(c);
                var probe = Path.Combine(c, ".write-test");
                File.WriteAllText(probe, "");
                File.Delete(probe);
                _dir = c;
                break;
            }
            catch { /* try the next location */ }
        }
        lock (Gate) Prune();
    }

    public static void SetDebug(bool enabled)
    {
        if (_debug == enabled) return;
        _debug = enabled;
        Info(LogCode.Config, $"debug logging {(enabled ? "enabled" : "disabled")}");
    }

    public static void Error(string code, string message, Exception? ex = null) => Write("ERROR", code, message, ex);
    public static void Warn(string code, string message, Exception? ex = null) => Write("WARN", code, message, ex);
    public static void Info(string code, string message) => Write("INFO", code, message, null);
    public static void Debug(string code, string message) { if (_debug) Write("DEBUG", code, message, null); }

    // Short, single-line exception summary. Stack traces only at Debug, as
    // they can be long and the type + message is usually enough.
    public static string Describe(Exception ex)
    {
        var e = ex is AggregateException agg && agg.InnerExceptions.Count == 1 ? agg.InnerExceptions[0] : ex;
        var sb = new StringBuilder($"{e.GetType().Name}: {OneLine(e.Message)}");
        if (e.InnerException is { } inner) sb.Append($" -> {inner.GetType().Name}: {OneLine(inner.Message)}");
        return sb.ToString();
    }

    // Server error bodies can be large or contain HTML; keep the log readable.
    public static string Truncate(string? s, int max = 300)
    {
        if (string.IsNullOrEmpty(s)) return "";
        s = OneLine(s);
        return s.Length <= max ? s : s[..max] + "...";
    }

    private static string OneLine(string s) => s.Replace("\r", " ").Replace("\n", " ");

    private static void Write(string level, string code, string message, Exception? ex)
    {
        var line = $"{DateTime.UtcNow:yyyy-MM-ddTHH:mm:ss.fffZ} {level,-5} {AgentInfo.Version} {code} {OneLine(message)}";
        if (level is "WARN" or "ERROR") AgentHealth.NoteLogged(code, Truncate(OneLine(ex is null ? message : $"{message} ({Describe(ex)})"), 300));
        if (ex is not null)
        {
            line += $" ({Describe(ex)})";
            if (_debug && ex.StackTrace is { } st) line += " | " + OneLine(st);
        }

        try { Console.WriteLine(line); } catch { /* no console attached */ }
        if (_dir is null) return;

        lock (Gate)
        {
            try
            {
                var path = CurrentFile(Encoding.UTF8.GetByteCount(line) + 2);
                File.AppendAllText(path, line + Environment.NewLine, Utf8NoBom);
            }
            catch { /* disk full or folder removed: never crash the agent over a log line */ }
        }
    }

    // Today's file, or the next numbered part if today's is full. Starting a
    // new file triggers pruning so the folder stays within the cap.
    private static string CurrentFile(int incomingBytes)
    {
        var stem = $"agent-{DateTime.UtcNow:yyyyMMdd}";
        var path = Path.Combine(_dir!, stem + ".log");
        var part = 0;
        while (File.Exists(path) && new FileInfo(path).Length + incomingBytes > MaxFileBytes)
        {
            part++;
            path = Path.Combine(_dir!, $"{stem}.{part}.log");
        }
        if (!File.Exists(path)) Prune(reserveOne: true);
        return path;
    }

    // Deletes the oldest log files so that, counting the file about to be
    // created (reserveOne), no more than MaxFiles remain.
    private static void Prune(bool reserveOne = false)
    {
        if (_dir is null) return;
        try
        {
            var files = new DirectoryInfo(_dir).GetFiles("agent-*.log")
                .OrderByDescending(f => f.LastWriteTimeUtc)
                .ThenByDescending(f => f.Name, StringComparer.Ordinal)
                .ToList();
            var keep = reserveOne ? MaxFiles - 1 : MaxFiles;
            foreach (var f in files.Skip(keep))
            {
                try { f.Delete(); } catch { /* locked by a viewer; try again next roll */ }
            }
        }
        catch { /* ignore */ }
    }
}

// Error type codes. Support searches the log for these, and later stories
// (D1 heartbeat, I2 diagnostics) report the most recent ones to the server,
// so treat them as a stable contract: add new codes, do not rename old ones.
internal static class LogCode
{
    public const string Startup = "STARTUP";
    public const string Shutdown = "SHUTDOWN";
    public const string AlreadyRunning = "ALREADY_RUNNING";
    public const string Config = "CONFIG";
    public const string ConfigInvalid = "CONFIG_INVALID";
    public const string Identity = "IDENTITY";
    public const string Enroll = "ENROLL";
    public const string EnrollFailed = "ENROLL_FAILED";
    public const string Policy = "POLICY";
    public const string PolicyFetchFailed = "POLICY_FETCH_FAILED";
    public const string Upload = "UPLOAD";
    public const string UploadFailed = "UPLOAD_FAILED";
    public const string Offline = "OFFLINE";
    public const string TokenRejected = "TOKEN_REJECTED";
    public const string DeviceDisabled = "DEVICE_DISABLED";
    public const string DeviceRetired = "DEVICE_RETIRED";
    public const string State = "STATE";
    public const string StateWriteFailed = "STATE_WRITE_FAILED";
    public const string SpoolCorrupt = "SPOOL_CORRUPT";
    public const string SpoolLocked = "SPOOL_LOCKED";
    public const string SpoolTruncated = "SPOOL_TRUNCATED";
    public const string EventsRejected = "EVENTS_REJECTED";
    public const string EventsQuarantined = "EVENTS_QUARANTINED";
    public const string Screenshot = "SCREENSHOT";
    public const string ScreenshotCaptureFailed = "SCREENSHOT_CAPTURE_FAILED";
    public const string ScreenshotUploadFailed = "SCREENSHOT_UPLOAD_FAILED";
    public const string WorkTrackerFailed = "WORKTRACKER_FAILED";
    public const string Power = "POWER";
    public const string Session = "SESSION";
    public const string Heartbeat = "HEARTBEAT";
    public const string NotMonitored = "NOT_MONITORED";
    public const string Watchdog = "WATCHDOG";
    public const string Diagnostics = "DIAGNOSTICS"; // I4: remote bundle upload
    public const string Update = "UPDATE"; // F5: download, swap, confirm, roll back
    public const string UpdateRefused = "UPDATE_REFUSED"; // F5: hash or signature check failed
    public const string ActivityGap = "ACTIVITY_GAP";
    public const string LoopError = "LOOP_ERROR";
    public const string LoopRestarted = "LOOP_RESTARTED";
    public const string LoopStalled = "LOOP_STALLED";
    // Network failure kinds (A5), from AgentNetworkException.Code.
    public const string ProxyAuthRequired = "PROXY_AUTH_REQUIRED";
    public const string ProxyError = "PROXY_ERROR";
    public const string DnsFailure = "DNS_FAILURE";
    public const string TlsError = "TLS_ERROR";
    public const string ConnectionFailed = "CONNECTION_FAILED";
    public const string Timeout = "TIMEOUT";
    public const string NetworkError = "NETWORK_ERROR";
    public const string Unhandled = "UNHANDLED";
    public const string Fatal = "FATAL";

    // The specific network code when the failure was a network error (A5),
    // otherwise the caller's own code.
    public static string For(Exception ex, string fallback) => ex is AgentNetworkException n ? n.Code : fallback;
}

internal static class AgentInfo
{
    // F6: the version is defined once, as <Version> in ProductivityAgent.csproj
    // (CI sets it from the release tag), and read here from the assembly. It is
    // what enrol, ingest, heartbeat and the log report, so the portal always
    // shows the version really running.
    public static readonly string Version = "win-" + Read();

    private static string Read()
    {
        var asm = typeof(AgentInfo).Assembly;
        var info = (System.Reflection.AssemblyInformationalVersionAttribute?)Attribute.GetCustomAttribute(asm, typeof(System.Reflection.AssemblyInformationalVersionAttribute));
        var v = info?.InformationalVersion ?? asm.GetName().Version?.ToString(3) ?? "0.0.0";
        var plus = v.IndexOf('+'); // strip the "+commit" suffix the SDK adds
        return plus >= 0 ? v[..plus] : v;
    }
}
