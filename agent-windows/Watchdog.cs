using System.Diagnostics;
using System.Text.Json;

namespace ProductivityAgent;

// Story D3: "ProductivityAgent.exe --watchdog --server ... --key ..." is run
// every minute by the per-user scheduled task (F4). It is quick and quiet:
//   - agent running and its health file fresh  -> nothing to do
//   - agent not running (crashed, killed)       -> start it
//   - agent running but health file stale       -> it is frozen: kill, start
// Each restart is recorded in agent.watchdog.json; the agent reports the last
// hour's count in its heartbeat and the server marks the PC DEGRADED above 3.
internal static class Watchdog
{
    public static readonly TimeSpan StaleAfter = DeviceAuth.Scaled(TimeSpan.FromMinutes(3));

    public static int Run(string[] args)
    {
        var dir = AppContext.BaseDirectory;
        // F7: health and restart records live with the state (per user under
        // %LOCALAPPDATA% for the per-machine install).
        var dataDir = DataDir(args, dir);
        var health = Path.Combine(dataDir, "agent.health.json");
        var running = Mutex.TryOpenExisting(SingleInstance.MutexName, out var m);
        m?.Dispose();

        string? reason = null;
        if (!running) reason = "agent not running";
        else
        {
            var age = File.Exists(health) ? DateTime.UtcNow - File.GetLastWriteTimeUtc(health) : TimeSpan.MaxValue;
            if (age > StaleAfter) reason = $"agent frozen (health file {(age == TimeSpan.MaxValue ? "missing" : $"{age.TotalSeconds:0}s old")})";
        }
        if (reason is null) return 0;

        AgentLog.Init();
        AgentLog.Warn(LogCode.Watchdog, $"watchdog: {reason}, restarting the agent");
        if (running) KillAgents();

        var agentArgs = args.Where(a => !a.Equals("--watchdog", StringComparison.OrdinalIgnoreCase)).ToArray();
        try
        {
            var psi = new ProcessStartInfo(Environment.ProcessPath ?? Path.Combine(dir, "ProductivityAgent.exe")) { UseShellExecute = false, WorkingDirectory = dir };
            foreach (var a in agentArgs) psi.ArgumentList.Add(a);
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            AgentLog.Error(LogCode.Watchdog, "watchdog could not start the agent", ex);
            return 1;
        }
        RecordRestart(dataDir, reason);
        return 0;
    }

    private static string DataDir(string[] args, string exeDir)
    {
        try { return Config.Load(args.Where(a => !a.Equals("--watchdog", StringComparison.OrdinalIgnoreCase)).ToArray()).DataDir; }
        catch { return Config.DefaultDataDir(exeDir); }
    }

    // Every other ProductivityAgent process in this Windows session (the
    // frozen one). Never touches other users' sessions.
    private static void KillAgents()
    {
        var me = Environment.ProcessId;
        var session = Process.GetCurrentProcess().SessionId;
        foreach (var p in Process.GetProcessesByName("ProductivityAgent"))
        {
            try
            {
                if (p.Id == me || p.SessionId != session) continue;
                ProcessGuard.Unprotect(p); // PT-116
                p.Kill();
                p.WaitForExit(5000);
            }
            catch { /* already gone */ }
            finally { p.Dispose(); }
        }
    }

    private sealed class Record
    {
        public List<string> restarts { get; set; } = new();
        public string? lastReason { get; set; }
    }

    private static string FilePath(string dir) => Path.Combine(dir, "agent.watchdog.json");

    private static void RecordRestart(string dir, string reason)
    {
        try
        {
            var path = FilePath(dir);
            var rec = File.Exists(path) ? JsonSerializer.Deserialize<Record>(File.ReadAllText(path)) ?? new Record() : new Record();
            var cutoff = DateTime.UtcNow.AddDays(-1);
            rec.restarts = rec.restarts.Where(t => DateTime.TryParse(t, null, System.Globalization.DateTimeStyles.RoundtripKind, out var d) && d.ToUniversalTime() > cutoff).ToList();
            rec.restarts.Add(DateTime.UtcNow.ToString("O"));
            rec.lastReason = reason;
            File.WriteAllText(path, JsonSerializer.Serialize(rec));
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.Watchdog, "could not record the watchdog restart", ex); }
    }

    // Restarts in the last hour, for the heartbeat.
    public static int RestartsLastHour(string dir)
    {
        try
        {
            var path = FilePath(dir);
            if (!File.Exists(path)) return 0;
            var rec = JsonSerializer.Deserialize<Record>(File.ReadAllText(path));
            var cutoff = DateTime.UtcNow.AddHours(-1);
            return rec?.restarts.Count(t => DateTime.TryParse(t, null, System.Globalization.DateTimeStyles.RoundtripKind, out var d) && d.ToUniversalTime() > cutoff) ?? 0;
        }
        catch { return 0; }
    }
}
