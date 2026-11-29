namespace ProductivityAgent;

// Story D4: notices when the agent's own loops have frozen (a deadlock, a
// stuck system call) and exits with code 3 so the watchdog (D3) restarts it,
// instead of sitting there recording nothing.
//
// Runs on a dedicated thread (not the thread pool, which a hang may have
// starved). Time is measured as awake time (AgentClock.AwakeMs), so sleep and
// hibernate never look like a hang.
internal static class HangMonitor
{
    public const int ExitCode = 3;

    private static readonly object Gate = new();
    private static readonly Dictionary<string, (long beatAwakeMs, Func<long> limitMs)> Loops = new();
    private static Thread? _thread;

    // limitMs is re-evaluated every check, so policy changes apply.
    public static void Watch(string loop, Func<long> limitMs)
    {
        lock (Gate) Loops[loop] = (AgentClock.AwakeMs, limitMs);
    }

    public static void Beat(string loop)
    {
        lock (Gate)
        {
            if (Loops.TryGetValue(loop, out var l)) Loops[loop] = (AgentClock.AwakeMs, l.limitMs);
        }
    }

    public static void Start(TimeSpan? checkEvery = null)
    {
        if (_thread is not null) return;
        var every = checkEvery ?? TimeSpan.FromSeconds(5);
        _thread = new Thread(() =>
        {
            while (true)
            {
                Thread.Sleep(every);
                if (Check() is { } stalled)
                {
                    ThreadPool.GetAvailableThreads(out var freeWorkers, out _);
                    AgentLog.Error(LogCode.LoopStalled,
                        $"loop_stalled: the {stalled.loop} loop has not run for {stalled.seconds:0}s (limit {stalled.limit:0}s); " +
                        $"thread pool: {ThreadPool.ThreadCount} threads, {freeWorkers} free, {ThreadPool.PendingWorkItemCount} queued. Exiting with code {ExitCode} so the watchdog restarts the agent.");
                    Environment.Exit(ExitCode);
                }
            }
        }) { IsBackground = true, Name = "HangMonitor" };
        _thread.Start();
    }

    // The first loop past its limit, or null.
    internal static (string loop, double seconds, double limit)? Check(long? nowAwakeMs = null)
    {
        var now = nowAwakeMs ?? AgentClock.AwakeMs;
        lock (Gate)
        {
            foreach (var (name, (beat, limit)) in Loops)
            {
                var since = now - beat;
                var max = limit();
                if (since > max) return (name, since / 1000.0, max / 1000.0);
            }
        }
        return null;
    }

    internal static void ResetForTests() { lock (Gate) Loops.Clear(); }
}
