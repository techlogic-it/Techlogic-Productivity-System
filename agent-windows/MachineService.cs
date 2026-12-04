// PT-118: the per-machine service. Installed by the MSI (admin install) as
// "TechlogicProductivity", running this exe with --service as LocalSystem.
// Every few minutes it:
//   1. reads the company's machine policy from the server (enrolment key),
//   2. writes the blocked websites into the browsers' enterprise policies
//      (PT-110): Edge and Chrome URLBlocklist, Firefox WebsiteFilter,
//   3. installs a signed update of the per-machine agent when one is offered
//      (the per-user updater cannot write to Program Files).
// Standard users cannot stop it, change its files or undo the browser policy.
// Run "ProductivityAgent.exe --service-once" as admin to apply once and print.

using System.Diagnostics;
using System.Net.Http;
using System.ServiceProcess;
using System.Text.Json;
using Microsoft.Win32;

namespace ProductivityAgent;

internal static class MachineService
{
    public const string ServiceName = "TechlogicProductivity";

    public static int Run(string[] args)
    {
        if (args.Any(a => a.Equals("--service-once", StringComparison.OrdinalIgnoreCase)))
        {
            AgentLog.Init(MachineLogDir());
            var r = Cycle(CancellationToken.None).GetAwaiter().GetResult();
            Console.WriteLine(r);
            return 0;
        }
        AgentLog.Init(MachineLogDir());
        ServiceBase.Run(new Host());
        return 0;
    }

    private static string MachineLogDir() =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "TechlogicProductivity", "logs");

    private sealed class Host : ServiceBase
    {
        private CancellationTokenSource? _cts;
        private Task? _loop;
        public Host() { ServiceName = MachineService.ServiceName; CanStop = true; }

        protected override void OnStart(string[] args)
        {
            _cts = new CancellationTokenSource();
            _loop = Task.Run(() => Loop(_cts.Token));
            AgentLog.Info(LogCode.Startup, $"machine service started ({AgentInfo.Version})");
        }

        protected override void OnStop()
        {
            _cts?.Cancel();
            try { _loop?.Wait(TimeSpan.FromSeconds(10)); } catch { /* stopping */ }
            AgentLog.Info(LogCode.Startup, "machine service stopped");
        }
    }

    private static async Task Loop(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            var wait = TimeSpan.FromMinutes(5);
            try
            {
                var result = await Cycle(token);
                if (result.CheckAgainSec is > 30 and < 3600) wait = TimeSpan.FromSeconds(result.CheckAgainSec);
            }
            catch (Exception ex) { AgentLog.Warn(LogCode.PolicyFetchFailed, "machine policy cycle failed", ex); }
            try { await Task.Delay(wait, token); } catch (TaskCanceledException) { break; }
        }
    }

    internal sealed record CycleResult(int Blocked, string? Update, int CheckAgainSec)
    {
        public override string ToString() => $"blocked sites applied: {Blocked}; update: {Update ?? "none"}";
    }

    private static async Task<CycleResult> Cycle(CancellationToken token)
    {
        var server = Config.MachineSetting("ServerUrl");
        var key = Config.MachineSetting("EnrollmentKey");
        if (string.IsNullOrEmpty(server) || string.IsNullOrEmpty(key)) return new CycleResult(0, "not configured", 300);

        var url = $"{server.TrimEnd('/')}/api/monitoring/machine-policy?device={Uri.EscapeDataString(Environment.MachineName)}&version={Uri.EscapeDataString(AgentInfo.Version)}";
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.Add("X-Enrollment-Key", key);
        using var res = await AgentHttp.SendAsync(req);
        var text = await res.Content.ReadAsStringAsync(token);
        if (!res.IsSuccessStatusCode)
        {
            AgentLog.Warn(LogCode.PolicyFetchFailed, $"machine policy returned HTTP {(int)res.StatusCode}");
            return new CycleResult(0, null, 300);
        }
        using var doc = JsonDocument.Parse(text);
        var root = doc.RootElement;
        var sites = root.TryGetProperty("blockedSites", out var bs) && bs.ValueKind == JsonValueKind.Array
            ? bs.EnumerateArray().Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!).ToList()
            : new List<string>();
        var applied = BrowserPolicy.Apply(sites);
        var check = root.TryGetProperty("checkAgainSec", out var ca) && ca.ValueKind == JsonValueKind.Number ? ca.GetInt32() : 300;

        string? update = null;
        if (root.TryGetProperty("update", out var up) && up.ValueKind == JsonValueKind.Object
            && up.TryGetProperty("url", out var u) && up.TryGetProperty("sha256", out var sha) && up.TryGetProperty("version", out var v))
            update = await MachineUpdater.TryInstall(v.GetString() ?? "", u.GetString() ?? "", sha.GetString() ?? "", token);
        return new CycleResult(applied, update, check);
    }
}

// PT-110: browser enterprise policies. Only our own entries are added or
// removed; entries the customer's IT set are kept.
internal static class BrowserPolicy
{
    private const string OursKey = @"SOFTWARE\Techlogic\Productivity\BlockedSites";
    internal static readonly (string Key, Func<string, IEnumerable<string>> Patterns)[] Browsers =
    {
        (@"SOFTWARE\Policies\Microsoft\Edge\URLBlocklist", s => new[] { s }),
        (@"SOFTWARE\Policies\Google\Chrome\URLBlocklist", s => new[] { s }),
        (@"SOFTWARE\Policies\Mozilla\Firefox\WebsiteFilter\Block", s => new[] { $"*://{s}/*", $"*://*.{s}/*" }),
    };

    // Pure: the browser's list after replacing what we wrote last time with
    // what we want now, keeping everything else in its order.
    public static List<string> Merge(IReadOnlyList<string> existing, IEnumerable<string> previouslyOurs, IEnumerable<string> ours)
    {
        var prev = new HashSet<string>(previouslyOurs, StringComparer.OrdinalIgnoreCase);
        var result = existing.Where(e => !prev.Contains(e)).ToList();
        foreach (var o in ours) if (!result.Contains(o, StringComparer.OrdinalIgnoreCase)) result.Add(o);
        return result;
    }

    // Writes every browser's list; returns how many sites are blocked.
    public static int Apply(IReadOnlyCollection<string> sites)
    {
        using var hklm = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64);
        foreach (var (key, patterns) in Browsers)
        {
            var ours = sites.SelectMany(patterns).ToList();
            try
            {
                using var ourRec = hklm.CreateSubKey(OursKey);
                var name = key.Replace('\\', '_');
                var previous = ourRec.GetValue(name) as string[] ?? Array.Empty<string>();
                if (previous.SequenceEqual(ours)) continue;
                using var k = hklm.CreateSubKey(key);
                var existing = NumberedValues(k);
                var merged = Merge(existing, previous, ours);
                foreach (var n in k.GetValueNames().Where(n => int.TryParse(n, out _))) k.DeleteValue(n, false);
                for (var i = 0; i < merged.Count; i++) k.SetValue((i + 1).ToString(), merged[i], RegistryValueKind.String);
                ourRec.SetValue(name, ours.ToArray(), RegistryValueKind.MultiString);
                AgentLog.Info(LogCode.Policy, $"browser policy updated: {key} ({ours.Count} of ours, {merged.Count} total)");
            }
            catch (Exception ex) { AgentLog.Warn(LogCode.Policy, $"could not write {key}", ex); }
        }
        return sites.Count;
    }

    private static List<string> NumberedValues(RegistryKey k) =>
        k.GetValueNames().Select(n => (ok: int.TryParse(n, out var i), i, n)).Where(x => x.ok).OrderBy(x => x.i)
            .Select(x => k.GetValue(x.n) as string).Where(v => !string.IsNullOrEmpty(v)).Select(v => v!).ToList();
}

// PT-118: updates for the per-machine install. Same checks as the per-user
// updater (SHA-256 and a Techlogic Authenticode signature). The running exe
// is renamed (Windows allows that), the new one put in its place, the users'
// agents are stopped (their logon task restarts them within a minute on the
// new exe) and the service exits so the service manager restarts it.
internal static class MachineUpdater
{
    public static async Task<string?> TryInstall(string version, string url, string sha256, CancellationToken token)
    {
        if (string.IsNullOrEmpty(url) || string.IsNullOrEmpty(sha256)) return null;
        var exe = Environment.ProcessPath;
        if (string.IsNullOrEmpty(exe)) return null;
        var dir = Path.GetDirectoryName(exe)!;
        var download = Path.Combine(dir, "ProductivityAgent.download");
        var old = Path.Combine(dir, "ProductivityAgent.old.exe");
        try
        {
            using (var res = await AgentHttp.SendAsync(new HttpRequestMessage(HttpMethod.Get, url), AgentHttp.UploadTimeout))
            {
                if (!res.IsSuccessStatusCode) return $"download failed (HTTP {(int)res.StatusCode})";
                await using var fs = File.Create(download);
                await res.Content.CopyToAsync(fs, token);
            }
            var problem = Updater.Verify(download, sha256);
            if (problem is not null)
            {
                AgentLog.Warn(LogCode.Policy, $"machine update {version} refused: {problem}");
                File.Delete(download);
                return $"refused: {problem}";
            }
            if (File.Exists(old)) File.Delete(old);
            File.Move(exe, old);
            File.Move(download, exe);
            AgentLog.Info(LogCode.Policy, $"machine update installed: {AgentInfo.Version} -> {version}; restarting");
            foreach (var p in Process.GetProcessesByName("ProductivityAgent").Where(p => p.Id != Environment.ProcessId))
                try { p.Kill(); } catch { /* another session's agent may already be gone */ }
            Environment.Exit(1); // the service manager restarts the service on the new exe
            return "installed";
        }
        catch (Exception ex)
        {
            AgentLog.Warn(LogCode.Policy, $"machine update {version} failed", ex);
            try { if (File.Exists(download)) File.Delete(download); } catch { }
            return "failed";
        }
    }
}

// PT-118: an agent running from the per-machine install removes what an
// earlier per-user install left for this user (autostart, watchdog task, the
// old exe), so only the protected copy runs. Data and identity are kept.
internal static class PerUserCleanup
{
    public static void RunIfPerMachine()
    {
        try
        {
            var exe = Environment.ProcessPath ?? "";
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!exe.StartsWith(pf, StringComparison.OrdinalIgnoreCase)) return;
            using (var run = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", true))
            {
                if (run?.GetValue("TechlogicProductivity") is string v && !v.Contains(pf, StringComparison.OrdinalIgnoreCase))
                {
                    run.DeleteValue("TechlogicProductivity", false);
                    AgentLog.Info(LogCode.Startup, "removed the per-user autostart (per-machine install now in use)");
                }
            }
            var userExe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TechlogicProductivity", "ProductivityAgent.exe");
            if (File.Exists(userExe)) { try { File.Delete(userExe); } catch { /* still running elsewhere: next sign-in */ } }
            var psi = new ProcessStartInfo("schtasks.exe", "/Delete /TN \"TechlogicProductivity Watchdog\" /F") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
            using var p = Process.Start(psi);
            p?.WaitForExit(5000);
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.Startup, "per-user cleanup failed", ex); }
    }
}
