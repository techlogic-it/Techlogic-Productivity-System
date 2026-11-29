using System.Runtime.InteropServices;

namespace ProductivityAgent;

// Time sources for sampling (story B1).
//  - UtcNow:  wall clock; can jump when the user or NTP changes the time.
//  - TickMs:  monotonic, keeps counting through sleep and hibernate.
//  - AwakeMs: monotonic, stops while the PC sleeps or hibernates
//             (QueryUnbiasedInterruptTime).
// TickMs - AwakeMs over an interval is how long the PC slept in it, and
// UtcNow - TickMs drifting apart is a clock change.
internal static class AgentClock
{
    [DllImport("kernel32.dll")]
    private static extern bool QueryUnbiasedInterruptTime(out ulong unbiasedTime100ns);

    public static DateTime UtcNow => DateTime.UtcNow + TimeSpan.FromMilliseconds(TestShift().wall);

    public static long TickMs => Environment.TickCount64 + TestShift().tick;

    public static long AwakeMs
    {
        get
        {
            var awake = QueryUnbiasedInterruptTime(out var t) ? (long)(t / 10_000) : Environment.TickCount64;
            return awake + TestShift().awake;
        }
    }

#if DEBUG
    // Debug builds only. AGENT_TEST_CLOCK simulates sleep and clock changes, e.g.
    //   "sleep@10=600,jump@25=3600,jump@40=-3600"
    // = at 10 s after start pretend the PC slept 600 s (wall and tick move,
    // awake does not); at 25 s move the wall clock forward 1 h; at 40 s back 1 h.
    private static readonly System.Diagnostics.Stopwatch Since = System.Diagnostics.Stopwatch.StartNew();
    private static readonly (string kind, double atSec, long ms)[] Script = ParseScript(Environment.GetEnvironmentVariable("AGENT_TEST_CLOCK"));

    private static (string, double, long)[] ParseScript(string? s)
    {
        if (string.IsNullOrWhiteSpace(s)) return Array.Empty<(string, double, long)>();
        var inv = System.Globalization.CultureInfo.InvariantCulture;
        return s.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(p => { var a = p.Split('@', '='); return (a[0], double.Parse(a[1], inv), (long)(double.Parse(a[2], inv) * 1000)); })
            .ToArray();
    }

    private static (long wall, long tick, long awake) TestShift()
    {
        long wall = 0, tick = 0;
        var t = Since.Elapsed.TotalSeconds;
        foreach (var (kind, at, ms) in Script)
        {
            if (t < at) continue;
            if (kind == "sleep") { wall += ms; tick += ms; }
            else if (kind == "jump") wall += ms;
        }
        return (wall, tick, 0);
    }
#else
    private static (long wall, long tick, long awake) TestShift() => (0, 0, 0);
#endif
}
