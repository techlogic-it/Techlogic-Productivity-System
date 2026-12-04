using System.Text.Json;

namespace ProductivityAgent;

// Configuration (read-only, provisioned at install) + runtime state. Resolution
// order: CLI flags, environment, JSON config file, then (F7, per-machine MSI)
// HKLM\SOFTWARE\Policies\Techlogic\Productivity and HKLM\SOFTWARE\Techlogic\Productivity.
internal sealed class Config
{
    public string ServerUrl { get; private set; } = "";
    public string? EnrollmentKey { get; private set; }
    public string? ClaimCode { get; private set; }
    public bool Once { get; private set; }
    // Debug-level logging: config file "debugLogging": true, env AGENT_DEBUG=1, or
    // --debug. The server can also switch it on per company through the policy.
    public bool DebugLogging { get; private set; }
    public string StatePath { get; private set; } = "";
    public string SpoolPath { get; private set; } = "";

    private int? _ovSample, _ovUpload, _ovIdle, _ovBatch;
    private bool? _ovTitles;

    // H2: the key saved (encrypted) at first start, used when it is not on the command line.
    public void UseSavedKey(string key) => EnrollmentKey = key;

    public static Config Load(string[] args) => Load(args, MachineSetting, null);

    // F7: values the MSI wrote (SERVER, KEY, CLAIM). Group Policy wins over the MSI.
    internal static string? MachineSetting(string name)
    {
        foreach (var key in new[] { @"SOFTWARE\Policies\Techlogic\Productivity", @"SOFTWARE\Techlogic\Productivity" })
        {
            try
            {
                using var k = Microsoft.Win32.RegistryKey.OpenBaseKey(Microsoft.Win32.RegistryHive.LocalMachine, Microsoft.Win32.RegistryView.Registry64).OpenSubKey(key);
                if (k?.GetValue(name) is string v && !string.IsNullOrWhiteSpace(v)) return v.Trim();
            }
            catch { /* no access: treat as unset */ }
        }
        return null;
    }

    // F7: where state, spool and health files live. Next to the exe for the
    // per-user install (F4); %LOCALAPPDATA%\TechlogicProductivity when the exe
    // is in a folder the user cannot write (Program Files, per-machine MSI), so
    // every user of a shared PC has their own state.
    internal static string DefaultDataDir(string exeDir, Func<string, bool>? writable = null)
    {
        writable ??= DirWritable;
        var pf = new[] { Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86) }
            .Where(p => !string.IsNullOrEmpty(p));
        var underProgramFiles = pf.Any(p => Path.GetFullPath(exeDir).StartsWith(Path.GetFullPath(p) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));
        if (!underProgramFiles && writable(exeDir)) return exeDir;
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TechlogicProductivity");
    }

    private static bool DirWritable(string dir)
    {
        try
        {
            var probe = Path.Combine(dir, $".write-test-{Environment.ProcessId}");
            File.WriteAllText(probe, "");
            File.Delete(probe);
            return true;
        }
        catch { return false; }
    }

    // Directory of the state file: health, watchdog and update records live here too.
    public string DataDir => Path.GetDirectoryName(Path.GetFullPath(StatePath)) ?? ".";

    internal static Config Load(string[] args, Func<string, string?> machine, string? exeDirOverride)
    {
        var cli = ParseArgs(args);
        var exeDir = exeDirOverride ?? Path.GetDirectoryName(Environment.ProcessPath) ?? Directory.GetCurrentDirectory();
        var configPath = cli.GetValueOrDefault("config")
                         ?? Environment.GetEnvironmentVariable("AGENT_CONFIG")
                         ?? Path.Combine(exeDir, "agent.config.json");

        JsonElement file = default;
        var hasFile = File.Exists(configPath);
        if (hasFile)
        {
            try { file = JsonDocument.Parse(File.ReadAllText(configPath)).RootElement; }
            catch (Exception e) { throw new Exception($"Invalid config file {configPath}: {e.Message}"); }
        }
        string? FromFile(string k) => hasFile && file.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

        var cfg = new Config
        {
            ServerUrl = cli.GetValueOrDefault("server")
                        ?? Environment.GetEnvironmentVariable("AGENT_SERVER_URL")
                        ?? FromFile("serverUrl") ?? machine("ServerUrl") ?? "",
            EnrollmentKey = cli.GetValueOrDefault("key")
                        ?? Environment.GetEnvironmentVariable("AGENT_ENROLLMENT_KEY")
                        ?? FromFile("enrollmentKey") ?? machine("EnrollmentKey"),
            ClaimCode = cli.GetValueOrDefault("claim")
                        ?? Environment.GetEnvironmentVariable("AGENT_CLAIM_CODE")
                        ?? FromFile("claimCode") ?? machine("ClaimCode"),
            Once = cli.ContainsKey("once"),
            DebugLogging = cli.ContainsKey("debug")
                        || Environment.GetEnvironmentVariable("AGENT_DEBUG") is "1" or "true"
                        || (hasFile && file.TryGetProperty("debugLogging", out var dbg) && dbg.ValueKind == JsonValueKind.True),
        };
        if (string.IsNullOrEmpty(cfg.ServerUrl))
            throw new Exception("serverUrl is required (--server / AGENT_SERVER_URL / config.serverUrl / MSI SERVER)");
        cfg.ServerUrl = cfg.ServerUrl.TrimEnd('/');

        var dataDir = DefaultDataDir(exeDir);
        cfg.StatePath = FromFile("statePath") ?? Path.Combine(dataDir, "agent.state.json");
        cfg.SpoolPath = FromFile("spoolPath") ?? Path.Combine(dataDir, "agent.spool.jsonl");
        try { Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(cfg.StatePath))!); } catch { /* reported when the state is saved */ }

        if (hasFile && file.TryGetProperty("policy", out var p) && p.ValueKind == JsonValueKind.Object)
        {
            if (p.TryGetProperty("sampleIntervalSec", out var a)) cfg._ovSample = a.GetInt32();
            if (p.TryGetProperty("uploadIntervalSec", out var b)) cfg._ovUpload = b.GetInt32();
            if (p.TryGetProperty("idleThresholdSec", out var c)) cfg._ovIdle = c.GetInt32();
            if (p.TryGetProperty("maxBatchSize", out var d)) cfg._ovBatch = d.GetInt32();
            if (p.TryGetProperty("collectWindowTitles", out var e)) cfg._ovTitles = e.GetBoolean();
        }
        return cfg;
    }

    public void ApplyPolicyOverride(Policy policy)
    {
        if (_ovSample is int s) policy.SampleIntervalSec = s;
        if (_ovUpload is int u) policy.UploadIntervalSec = u;
        if (_ovIdle is int i) policy.IdleThresholdSec = i;
        if (_ovBatch is int b) policy.MaxBatchSize = b;
        if (_ovTitles is bool t) policy.CollectWindowTitles = t;
    }

    private static Dictionary<string, string?> ParseArgs(string[] argv)
    {
        var o = new Dictionary<string, string?>();
        for (var i = 0; i < argv.Length; i++)
        {
            switch (argv[i])
            {
                case "--server": o["server"] = argv[++i]; break;
                case "--key": o["key"] = argv[++i]; break;
                case "--claim": o["claim"] = argv[++i]; break;
                case "--config": o["config"] = argv[++i]; break;
                case "--once": o["once"] = null; break;
                case "--debug": o["debug"] = null; break;
            }
        }
        return o;
    }
}

internal sealed class AgentState
{
    public string? DeviceId { get; set; }
    public string? AgentToken { get; set; }
    public string? EnrolledKey { get; set; } // the company key this device enrolled with
    public bool Claimed { get; set; }
    // Last policy received from the server, so a PC that starts offline runs
    // with the company's real settings instead of defaults (A1).
    public Policy? LastPolicy { get; set; }
    // Set when the server answers 410 device_retired (A2): stay idle until reinstalled.
    public bool Retired { get; set; }
    // Last time this device re-enrolled after a token rejection; limits re-enrol to one per 15 min.
    public DateTime? LastReEnrolAt { get; set; }

    // H1: the token and the enrolment key are stored DPAPI-encrypted for this
    // Windows user ("dp1:..."). A plain-text file from an older version is
    // read once and rewritten encrypted. A file copied from another user or
    // PC cannot be decrypted: the token is then treated as missing and the
    // agent re-enrols with its key (A2) or reports not enrolled.
    public static AgentState Load(string path)
    {
        if (File.Exists(path))
        {
            try
            {
                var s = JsonSerializer.Deserialize<AgentState>(File.ReadAllText(path)) ?? new AgentState();
                var plain = (s.AgentToken is { Length: > 0 } t && !Secure.IsProtected(t)) || (s.EnrolledKey is { Length: > 0 } k && !Secure.IsProtected(k));
                if (s.AgentToken is not null) s.AgentToken = Secure.Unprotect(s.AgentToken);
                if (s.EnrolledKey is not null) s.EnrolledKey = Secure.Unprotect(s.EnrolledKey);
                if (plain)
                {
                    try { s.Save(path); AgentLog.Info(LogCode.State, "state file migrated: token and key are now encrypted (H1)"); }
                    catch (Exception ex) { AgentLog.Warn(LogCode.StateWriteFailed, "could not rewrite the state file encrypted", ex); }
                }
                return s;
            }
            catch { /* fall through */ }
        }
        return new AgentState();
    }

    public void Save(string path)
    {
        var onDisk = new AgentState
        {
            DeviceId = DeviceId,
            AgentToken = string.IsNullOrEmpty(AgentToken) ? AgentToken : Secure.Protect(AgentToken),
            EnrolledKey = string.IsNullOrEmpty(EnrolledKey) ? EnrolledKey : Secure.Protect(EnrolledKey),
            Claimed = Claimed,
            LastPolicy = LastPolicy,
            Retired = Retired,
            LastReEnrolAt = LastReEnrolAt,
        };
        var dir = Path.GetDirectoryName(Path.GetFullPath(path));
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        // Atomic: a crash never leaves a half-written state file.
        var tmp = path + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(onDisk, new JsonSerializerOptions { WriteIndented = true }));
        File.Move(tmp, path, overwrite: true);
    }
}

internal sealed class Policy
{
    public int SampleIntervalSec { get; set; }
    public int IdleThresholdSec { get; set; }
    public int UploadIntervalSec { get; set; }
    public bool CollectWindowTitles { get; set; }
    public int MaxBatchSize { get; set; }
    // Periodic desktop screenshots — off unless the company has opted in (see
    // MonitoringSetting.screenshotsEnabled); server-controlled, not agent-side.
    public bool CollectScreenshots { get; set; }
    public int ScreenshotIntervalSec { get; set; }
    // Desktop work-tracker widget — off unless the company opted in (see
    // MonitoringSetting.workTrackerEnabled). Independent of screenshots/activity
    // tracking, which run regardless of this.
    public bool WorkTrackerEnabled { get; set; }
    // A12/H5: show the notification-area icon (default on, for transparency).
    public bool ShowTrayIcon { get; set; } = true;
    // H6: never capture a screenshot while one of these is in front.
    public List<string> ScreenshotExcludedApps { get; set; } = new();
    public List<string> ScreenshotExcludedKeywords { get; set; } = new();

    // H6: true when the foreground window must not be captured.
    public bool ExcludesFromScreenshot(string processName, string? title)
    {
        if (ScreenshotExcludedApps.Any(a => string.Equals(a, processName, StringComparison.OrdinalIgnoreCase))) return true;
        return title is not null && ScreenshotExcludedKeywords.Any(k => k.Length > 0 && title.Contains(k, StringComparison.OrdinalIgnoreCase));
    }
    // OH1: outside office hours, "OVERTIME" (keep tracking) or "IGNORE" (pause).
    // Office hours are the person's (team overrides applied), local to Timezone.
    public string OutsideHours { get; set; } = "OVERTIME";
    public string OfficeStart { get; set; } = "08:00";
    public string OfficeEnd { get; set; } = "18:00";
    public List<int> WorkingDays { get; set; } = new() { 1, 2, 3, 4, 5 };
    public string Timezone { get; set; } = "Europe/London";
    // PT-104: screenshots only between these local times on working days (null = always).
    public string? ScreenshotStart { get; set; }
    public string? ScreenshotEnd { get; set; }
    public bool InScreenshotWindow(DateTime utcNow) => OfficeHours.InWindow(utcNow, this, ScreenshotStart, ScreenshotEnd);

    // OH1: true when capture must pause now because it is outside office hours.
    public bool PausedOutsideHours(DateTime utcNow) =>
        string.Equals(OutsideHours, "IGNORE", StringComparison.OrdinalIgnoreCase) && !OfficeHours.IsInside(utcNow, this);

    // Server's policy id (D1), echoed in the heartbeat so the server can say "refresh".
    public string? Version { get; set; }
    // Server switch for Debug-level logging on this company's agents (I1).
    public bool DebugLogging { get; set; }

    public string Describe() =>
        $"sample {SampleIntervalSec}s, upload {UploadIntervalSec}s, idle {IdleThresholdSec}s, titles {CollectWindowTitles}, screenshots {CollectScreenshots}, work tracker {WorkTrackerEnabled}";

    public static Policy Default() => new()
    {
        SampleIntervalSec = 5,
        IdleThresholdSec = 300,
        UploadIntervalSec = 60,
        CollectWindowTitles = true,
        MaxBatchSize = 1000,
        CollectScreenshots = false,
        ScreenshotIntervalSec = 300,
        WorkTrackerEnabled = false,
    };
}

// Offline spool: JSONL, one event per line, idempotent on retry (UUID per event).
// A9: one line of agent.quarantine.jsonl.
internal sealed class QuarantinedEvent
{
    public string quarantinedAt { get; set; } = "";
    public string reason { get; set; } = "";
    public Event? ev { get; set; }
}

// All access is serialised (A10: the capture loop and the session-end
// handler run on different threads).
internal static class Spool
{
    private static readonly object Gate = new();

    // H3: every line is DPAPI-encrypted for this Windows user, so window
    // titles never sit on disk in plain text. Plain lines from older versions
    // are still read, and re-encrypted whenever the file is rewritten.
    public static void Append<T>(string path, IEnumerable<T> events)
    {
        var lines = events.Select(e => Secure.Protect(JsonSerializer.Serialize(e))).ToArray();
        if (lines.Length == 0) return;
        lock (Gate) File.AppendAllLines(path, lines);
    }

    public static List<Event> ReadAll(string path) => ReadAll<Event>(path);

    public static List<T> ReadAll<T>(string path) where T : class
    {
        var list = new List<T>();
        string[] lines;
        lock (Gate)
        {
            if (!File.Exists(path)) return list;
            lines = File.ReadAllLines(path);
        }
        var corrupt = 0;
        foreach (var line in lines)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            if (TryParse<T>(line) is { } e) list.Add(e); else corrupt++;
        }
        if (corrupt > 0) AgentLog.Warn(LogCode.SpoolCorrupt, $"skipped {corrupt} corrupt line(s) in the offline spool");
        return list;
    }

    // Removes the first `count` valid events (and any corrupt lines among
    // them), keeping everything after, including lines appended since ReadAll.
    public static void RemoveFirst(string path, int count) => RemoveFirst<Event>(path, count);

    public static void RemoveFirst<T>(string path, int count) where T : class
    {
        lock (Gate)
        {
            if (!File.Exists(path)) return;
            var lines = File.ReadAllLines(path);
            var removed = 0;
            var i = 0;
            for (; i < lines.Length && removed < count; i++)
            {
                if (string.IsNullOrWhiteSpace(lines[i])) continue;
                if (TryParse<T>(lines[i]) is not null) removed++;
            }
            WriteAtomic(path, lines.Skip(i).Where(l => !string.IsNullOrWhiteSpace(l)).ToArray());
        }
    }

    public static void Clear(string path) { lock (Gate) { if (File.Exists(path)) File.Delete(path); } }

    // A8 limits for the activity spool.
    public const long MaxBytes = 50L * 1024 * 1024;
    public static readonly TimeSpan MaxAge = TimeSpan.FromDays(14);

    // A8: remove confirmed events by id (atomic rewrite). Corrupt lines go too.
    public static void RemoveIds(string path, ISet<string> ids)
    {
        if (ids.Count == 0) return;
        lock (Gate)
        {
            if (!File.Exists(path)) return;
            var keep = File.ReadAllLines(path).Where(l => !string.IsNullOrWhiteSpace(l) && TryParse<Event>(l) is { } e && !ids.Contains(e.clientEventId)).ToArray();
            WriteAtomic(path, keep);
        }
    }

    // A8: keep the spool under maxBytes and maxAge, dropping the oldest events
    // first. Returns how many were dropped.
    public static int EnforceLimits(string path, long maxBytes, TimeSpan maxAge)
    {
        lock (Gate)
        {
            if (!File.Exists(path)) return 0;
            var size = new FileInfo(path).Length;
            var cutoff = DateTime.UtcNow - maxAge;
            string? first;
            using (var r = new StreamReader(path)) first = r.ReadLine();
            var firstOld = first is not null && TryParse<Event>(first) is { } fe && IsOlder(fe, cutoff);
            if (size <= maxBytes && !firstOld) return 0;

            var lines = File.ReadAllLines(path).Where(l => !string.IsNullOrWhiteSpace(l)).ToList();
            var dropped = 0;
            while (lines.Count > 0 && (TryParse<Event>(lines[0]) is not { } e || IsOlder(e, cutoff))) { lines.RemoveAt(0); dropped++; }
            long total = lines.Sum(l => (long)System.Text.Encoding.UTF8.GetByteCount(l) + 2);
            while (lines.Count > 0 && total > maxBytes)
            {
                total -= System.Text.Encoding.UTF8.GetByteCount(lines[0]) + 2;
                lines.RemoveAt(0);
                dropped++;
            }
            WriteAtomic(path, lines.ToArray());
            return dropped;
        }
    }

    private static bool IsOlder(Event e, DateTime cutoffUtc) =>
        DateTime.TryParse(e.startTime, null, System.Globalization.DateTimeStyles.RoundtripKind, out var t) && t.ToUniversalTime() < cutoffUtc;

    // Write to a temp file and rename over the original, so a crash never
    // leaves a half-written spool (A8).
    private static void WriteAtomic(string path, string[] lines)
    {
        if (lines.Length == 0) { File.Delete(path); return; }
        var tmp = path + ".tmp";
        File.WriteAllLines(tmp, lines.Select(l => Secure.IsProtected(l) ? l : Secure.Protect(l)));
        File.Move(tmp, path, overwrite: true);
    }

    private static T? TryParse<T>(string line) where T : class
    {
        try
        {
            var json = Secure.IsProtected(line) ? Secure.Unprotect(line) : line;
            return json is null ? null : JsonSerializer.Deserialize<T>(json);
        }
        catch { return null; }
    }
}

// OH1: is an instant inside the policy's office hours? Pure, for tests.
internal static class OfficeHours
{
    public static bool IsInside(DateTime utc, Policy p)
    {
        TimeZoneInfo tz;
        // Unknown zone or bad times: do not pause. The server still drops
        // anything outside office hours, so nothing is stored either way.
        try { tz = TimeZoneInfo.FindSystemTimeZoneById(p.Timezone); } catch { return true; }
        if (!TryMinutes(p.OfficeStart, out var start) || !TryMinutes(p.OfficeEnd, out var end)) return true;
        var local = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utc, DateTimeKind.Utc), tz);
        var isoDay = local.DayOfWeek == DayOfWeek.Sunday ? 7 : (int)local.DayOfWeek;
        if (!p.WorkingDays.Contains(isoDay)) return false;
        var minute = local.Hour * 60 + local.Minute;
        return minute >= start && minute < end;
    }

    // PT-104: inside [start, end) local time on a working day. No (valid) window = always.
    public static bool InWindow(DateTime utc, Policy p, string? start, string? end)
    {
        if (!TryMinutes(start, out var s) || !TryMinutes(end, out var e) || e <= s) return true;
        TimeZoneInfo tz;
        try { tz = TimeZoneInfo.FindSystemTimeZoneById(p.Timezone); } catch { return true; }
        var local = TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utc, DateTimeKind.Utc), tz);
        var isoDay = local.DayOfWeek == DayOfWeek.Sunday ? 7 : (int)local.DayOfWeek;
        if (!p.WorkingDays.Contains(isoDay)) return false;
        var minute = local.Hour * 60 + local.Minute;
        return minute >= s && minute < e;
    }

    private static bool TryMinutes(string? hhmm, out int minutes)
    {
        minutes = 0;
        var parts = (hhmm ?? "").Split(':');
        if (parts.Length != 2 || !int.TryParse(parts[0], out var h) || !int.TryParse(parts[1], out var m) || h is < 0 or > 23 || m is < 0 or > 59) return false;
        minutes = h * 60 + m;
        return true;
    }
}

// PT-111: suspected mouse jiggler. A jiggler (USB stick or app) keeps moving
// the pointer, so Windows never sees the PC as idle. Over the idle window
// (default 5 minutes) it is suspected when:
//   - there was input in at least `minInputs` samples, and
//   - every sample with input also moved the pointer (no typing, clicks or
//     scrolling: those are input without pointer movement), and
//   - the pointer never left a small box (`boxPx`).
// Typing, clicking, scrolling or real mouse use breaks one of the rules.
// Limits: a jiggler that draws big circles, or moves and returns between two
// samples, is not caught; screenshots remain the fallback.
internal sealed class JiggleDetector
{
    private readonly record struct Sample(DateTime At, int X, int Y, bool Input, bool Moved);
    private readonly Queue<Sample> _samples = new();
    private (int X, int Y)? _last;

    public void Observe(DateTime at, int x, int y, bool inputSinceLast)
    {
        // The first sample has nothing to compare with: do not count it as typing.
        var moved = _last is not { } l || l.X != x || l.Y != y;
        _last = (x, y);
        _samples.Enqueue(new Sample(at, x, y, inputSinceLast, moved));
        while (_samples.Count > 0 && (at - _samples.Peek().At).TotalMinutes > 60) _samples.Dequeue();
    }

    public bool Suspected(DateTime now, int windowSec, int boxPx = 50, int minInputs = 6)
    {
        var from = now.AddSeconds(-windowSec);
        var win = _samples.Where(s => s.At >= from).ToList();
        if (win.Count < 2 || (now - win[0].At).TotalSeconds < windowSec * 0.9) return false; // not enough history
        var inputs = win.Where(s => s.Input).ToList();
        if (inputs.Count < minInputs) return false;
        if (inputs.Any(s => !s.Moved)) return false; // typing, clicking or scrolling
        return win.Max(s => s.X) - win.Min(s => s.X) <= boxPx && win.Max(s => s.Y) - win.Min(s => s.Y) <= boxPx;
    }
}
