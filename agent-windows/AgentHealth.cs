namespace ProductivityAgent;

// In-process health counters (A3). The heartbeat (D1) will report these to
// the server so a PC whose loop keeps failing shows as DEGRADED, not HEALTHY.
internal static class AgentHealth
{
    private static readonly object Gate = new();
    private static readonly Dictionary<string, int> ConsecutiveFailures = new();
    private static int _loopRestarts;
    private static string? _lastError;
    private static DateTime? _lastErrorAt;

    public static DateTime StartedAt { get; } = DateTime.UtcNow;
    public static int LoopRestarts { get { lock (Gate) return _loopRestarts; } }
    public static string? LastError { get { lock (Gate) return _lastError; } }
    public static DateTime? LastErrorAt { get { lock (Gate) return _lastErrorAt; } }

    // D1: the most recent WARN/ERROR log line, reported in the heartbeat.
    private static string? _lastLoggedCode, _lastLoggedMessage;
    private static DateTime? _lastLoggedAt;
    public static (string? code, string? message, DateTime? at) LastLogged { get { lock (Gate) return (_lastLoggedCode, _lastLoggedMessage, _lastLoggedAt); } }
    public static void NoteLogged(string code, string message)
    {
        lock (Gate) { _lastLoggedCode = code; _lastLoggedMessage = message; _lastLoggedAt = DateTime.UtcNow; }
    }

    public static int RecordLoopRestart(Exception ex)
    {
        lock (Gate)
        {
            _loopRestarts++;
            SetLastError("loop", ex);
            return _loopRestarts;
        }
    }

    // Returns how many times in a row this step has now failed.
    public static int StepFailed(string step, Exception ex)
    {
        lock (Gate)
        {
            ConsecutiveFailures[step] = ConsecutiveFailures.GetValueOrDefault(step) + 1;
            SetLastError(step, ex);
            return ConsecutiveFailures[step];
        }
    }

    public static void StepSucceeded(string step)
    {
        lock (Gate) ConsecutiveFailures.Remove(step);
    }

    public static int FailuresInARow(string step)
    {
        lock (Gate) return ConsecutiveFailures.GetValueOrDefault(step);
    }

    private static void SetLastError(string step, Exception ex)
    {
        _lastError = $"{step}: {AgentLog.Describe(ex)}";
        _lastErrorAt = DateTime.UtcNow;
    }
}

#if DEBUG
// Test-only fault injection, compiled out of Release builds.
// AGENT_TEST_FAULTS=sample:3 makes the next 3 calls to SampleOnce throw.
internal static class TestFaults
{
    private static readonly Dictionary<string, int> Remaining = Parse(Environment.GetEnvironmentVariable("AGENT_TEST_FAULTS"));

    public static void MaybeThrow(string point)
    {
        lock (Remaining)
        {
            if (Remaining.TryGetValue(point, out var n) && n > 0)
            {
                Remaining[point] = n - 1;
                throw new InvalidOperationException($"injected test fault at {point}");
            }
        }
    }

    private static Dictionary<string, int> Parse(string? spec)
    {
        var d = new Dictionary<string, int>();
        if (string.IsNullOrWhiteSpace(spec)) return d;
        foreach (var part in spec.Split(',', StringSplitOptions.RemoveEmptyEntries))
        {
            var kv = part.Split(':');
            d[kv[0].Trim()] = kv.Length > 1 && int.TryParse(kv[1], out var n) ? n : int.MaxValue;
        }
        return d;
    }
}
#endif
