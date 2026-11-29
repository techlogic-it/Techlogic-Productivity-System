using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;

namespace ProductivityAgent;

// Story I2: "ProductivityAgent.exe --diagnose" tests everything the agent
// needs and writes a plain-English PASS / WARN / FAIL report next to the log
// (diagnose-YYYYMMDD-HHMMSS.txt), then shows it. Nothing secret is printed:
// no token, enrolment key or window title.
internal static class Diagnose
{
    internal sealed record Check(string Name, string Result, string Detail, string? Fix = null);

    public static int Run(string[] args, bool show = true)
    {
        var (report, path) = Build(args);
        Console.WriteLine(report);
        if (show)
        {
            try { Process.Start(new ProcessStartInfo("notepad.exe", $"\"{path}\"") { UseShellExecute = false }); }
            catch { /* no desktop: the file is still there */ }
        }
        return report.Contains("FAIL ") ? 1 : 0;
    }

    public static (string report, string path) Build(string[] args)
    {
        var checks = new List<Check>();
        Config? cfg = null;
        AgentState? state = null;
        try
        {
            cfg = Config.Load(args);
            checks.Add(new("Configuration", "PASS", $"server {cfg.ServerUrl}"));
        }
        catch (Exception ex)
        {
            checks.Add(new("Configuration", "FAIL", AgentLog.Truncate(ex.Message, 200), "Run the company installer again."));
        }

        if (cfg is not null)
        {
            state = AgentState.Load(cfg.StatePath);
            checks.Add(string.IsNullOrEmpty(state.AgentToken)
                ? new("Enrolment", string.IsNullOrEmpty(cfg.EnrollmentKey) ? "FAIL" : "WARN", "not enrolled yet", "The agent enrols by itself once it reaches the server. If it never does, run the company installer again.")
                : new("Enrolment", "PASS", $"enrolled as device {state.DeviceId}"));

            var uri = new Uri(cfg.ServerUrl);
            var route = AgentHttp.DescribeRoute(cfg.ServerUrl);
            checks.Add(new("Network route", "INFO", route));

            // DNS (only meaningful when not going through a proxy that resolves for us).
            try
            {
                var addrs = Dns.GetHostAddresses(uri.Host);
                checks.Add(new("DNS", "PASS", $"{uri.Host} -> {string.Join(", ", addrs.Take(3).Select(a => a.ToString()))}"));
            }
            catch (SocketException ex)
            {
                checks.Add(new("DNS", route.StartsWith("via proxy") ? "WARN" : "FAIL", $"{uri.Host} could not be resolved ({ex.SocketErrorCode})",
                    route.StartsWith("via proxy") ? "The proxy resolves names, so this may be fine; see the next checks." : $"Check this PC has internet access and can resolve {uri.Host}."));
            }

            // Reachability, TLS and proxy, via the same HTTP client the agent uses.
            var health = Get($"{cfg.ServerUrl}/healthz", null);
            checks.Add(health.ok
                ? new("Server reachable (TLS, proxy)", "PASS", $"{uri.Host} answered in {health.ms} ms")
                : new("Server reachable (TLS, proxy)", "FAIL", health.detail, FixFor(health.kind, uri.Host)));

            if (!string.IsNullOrEmpty(state.AgentToken))
            {
                var cfgCall = Get($"{cfg.ServerUrl}/api/monitoring/config", state.AgentToken);
                if (cfgCall.ok)
                {
                    checks.Add(new("Token accepted, policy fetched", "PASS", "the server accepted this PC's token"));
                    if (cfgCall.serverDate is { } sd)
                    {
                        var skew = (DateTime.UtcNow - sd).TotalSeconds;
                        checks.Add(Math.Abs(skew) <= 120
                            ? new("Clock", "PASS", $"within {Math.Abs(skew):0} s of the server")
                            : new("Clock", "FAIL", $"PC clock is {Math.Abs(skew) / 60:0} minutes {(skew > 0 ? "ahead of" : "behind")} the server", "Settings, Time and language, Date and time: turn on 'Set time automatically' and click 'Sync now'."));
                    }
                }
                else checks.Add(new("Token accepted, policy fetched", cfgCall.status is 401 or 403 or 410 ? "FAIL" : "WARN", cfgCall.detail,
                    cfgCall.status switch
                    {
                        401 => "The token was rejected; the agent re-enrols by itself within 15 minutes.",
                        403 => "This PC is retired in the portal. Restore it on the Devices page.",
                        410 => "This PC was retired for good. Uninstall, then run the company installer.",
                        _ => "See the network checks above.",
                    }));
            }
        }

        // Capture.
        try
        {
            var fg = Capture.GetForeground();
            checks.Add(fg.ProcessName != "unknown"
                ? new("Foreground app capture", "PASS", $"sees {fg.ProcessName} (window title not shown)")
                : new("Foreground app capture", "WARN", "no foreground window (locked screen or no desktop)"));
        }
        catch (Exception ex) { checks.Add(new("Foreground app capture", "FAIL", AgentLog.Describe(ex))); }

        var policy = state?.LastPolicy;
        if (policy?.CollectScreenshots == true)
        {
            var jpg = Capture.CaptureScreenJpeg();
            checks.Add(jpg is { Length: > 0 }
                ? new("Screenshot capture", "PASS", $"{jpg.Length / 1024} KB image captured (not saved)")
                : new("Screenshot capture", "FAIL", "could not capture the screen", "Normal while locked; otherwise send the support bundle."));
        }
        else checks.Add(new("Screenshot capture", "INFO", "screenshots are off for this company"));

        // Local state.
        if (cfg is not null)
        {
            try
            {
                var spool = File.Exists(cfg.SpoolPath) ? new FileInfo(cfg.SpoolPath).Length : 0;
                var lines = File.Exists(cfg.SpoolPath) ? File.ReadLines(cfg.SpoolPath).Count() : 0;
                checks.Add(new("Offline spool", lines > 5000 ? "WARN" : "PASS", $"{lines} event(s) waiting, {spool / 1024} KB", lines > 5000 ? "A large backlog: the PC may have been offline for a long time." : null));
            }
            catch (Exception ex) { checks.Add(new("Offline spool", "WARN", AgentLog.Describe(ex))); }
        }
        var running = Mutex.TryOpenExisting(SingleInstance.MutexName, out var m); m?.Dispose();
        checks.Add(running ? new("Agent running", "PASS", "an agent is running in this session") : new("Agent running", "FAIL", "no agent is running in this session", "Sign out and back in, or run the company installer again."));
        checks.Add(WatchdogTaskCheck());

        var sb = new StringBuilder();
        sb.AppendLine($"Techlogic Productivity agent diagnostics, {AgentInfo.Version}");
        sb.AppendLine($"PC {Environment.MachineName}, user {Environment.UserName}, {DateTime.Now:yyyy-MM-dd HH:mm:ss} ({TimeZoneInfo.Local.Id})");
        sb.AppendLine(new string('-', 72));
        foreach (var c in checks)
        {
            sb.AppendLine($"{c.Result,-5} {c.Name}: {c.Detail}");
            if (c.Fix is not null && c.Result is "FAIL" or "WARN") sb.AppendLine($"      What to do: {c.Fix}");
        }
        sb.AppendLine(new string('-', 72));
        var fails = checks.Count(c => c.Result == "FAIL");
        sb.AppendLine(fails == 0 ? "Result: everything the agent needs is working." : $"Result: {fails} problem(s) found. Send this file to Techlogic support if the steps above do not fix it.");
        var text = sb.ToString();

        var dir = AgentLog.Directory ?? Path.GetTempPath();
        var path = Path.Combine(dir, $"diagnose-{DateTime.Now:yyyyMMdd-HHmmss}.txt");
        try { File.WriteAllText(path, text); } catch { path = Path.Combine(Path.GetTempPath(), Path.GetFileName(path)); File.WriteAllText(path, text); }
        return (text, path);
    }

    private static Check WatchdogTaskCheck()
    {
        try
        {
            var psi = new ProcessStartInfo("schtasks", "/Query /TN \"TechlogicProductivity Watchdog\"") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
            using var p = Process.Start(psi)!;
            p.WaitForExit(10_000);
            return p.ExitCode == 0
                ? new("Watchdog task", "PASS", "the restart task is registered")
                : new("Watchdog task", "WARN", "the restart task is not registered", "Run the latest company installer so a crashed agent is restarted automatically.");
        }
        catch (Exception ex) { return new("Watchdog task", "WARN", AgentLog.Describe(ex)); }
    }

    private static (bool ok, int status, string detail, string? kind, long ms, DateTime? serverDate) Get(string url, string? token)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Get, url);
            if (token is not null) req.Headers.Add("Authorization", $"Bearer {token}");
            using var res = AgentHttp.SendAsync(req).GetAwaiter().GetResult();
            var date = res.Headers.Date?.UtcDateTime;
            return res.IsSuccessStatusCode
                ? (true, (int)res.StatusCode, "ok", null, sw.ElapsedMilliseconds, date)
                : (false, (int)res.StatusCode, $"HTTP {(int)res.StatusCode} from {new Uri(url).Host}", null, sw.ElapsedMilliseconds, date);
        }
        catch (AgentNetworkException ex) { return (false, 0, ex.Message, ex.Kind, sw.ElapsedMilliseconds, null); }
        catch (Exception ex) { return (false, 0, AgentLog.Describe(ex), null, sw.ElapsedMilliseconds, null); }
    }

    internal static string? FixFor(string? kind, string host) => kind switch
    {
        NetErrorKind.ProxyAuthRequired => $"Proxy refused the connection to {host}. Ask your IT team to allow {host} through the proxy for signed-in users (or exempt User-Agent TechlogicProductivityAgent/*).",
        NetErrorKind.ProxyError => $"Proxy refused the connection to {host}. Ask your IT team to add {host} (HTTPS, port 443) to the proxy allow-list.",
        NetErrorKind.DnsFailure => $"This PC cannot resolve {host}. Check the internet connection and DNS.",
        NetErrorKind.TlsError => $"The secure connection to {host} is blocked or inspected. Ask your IT team to exclude {host} from TLS inspection, and check the PC clock.",
        NetErrorKind.ConnectionFailed => $"Connection to {host} refused. Ask your IT team to allow outbound HTTPS (443) to {host}.",
        NetErrorKind.Timeout => $"No answer from {host} in time. Check the connection; if it keeps happening, contact support.",
        _ => $"Check this PC can reach {host}.",
    };
}
