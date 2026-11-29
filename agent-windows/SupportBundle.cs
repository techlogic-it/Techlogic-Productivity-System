using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;

namespace ProductivityAgent;

// Story I3: one step to collect what support needs. "ProductivityAgent.exe
// --bundle" (and the tray menu, H5) writes a ZIP to the desktop with:
//   - the agent logs from the last 3 days (they never contain titles,
//     tokens or keys, H3)
//   - a fresh diagnose report (I2)
//   - the agent state with the token and enrolment key removed
//   - version and PC details
// The spool (activity, window titles) and screenshots are never included.
internal static class SupportBundle
{
    public static int Run(string[] args)
    {
        var path = Create(args, Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
        Console.WriteLine($"Support bundle written to {path}");
        try { Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{path}\"") { UseShellExecute = false }); } catch { /* no desktop */ }
        return 0;
    }

    public static string Create(string[] args, string outDir)
    {
        Directory.CreateDirectory(outDir);
        var zipPath = Path.Combine(outDir, $"TechlogicProductivity-diagnostics-{Environment.MachineName}-{DateTime.Now:yyyyMMdd-HHmm}.zip");
        if (File.Exists(zipPath)) File.Delete(zipPath);
        using var zip = ZipFile.Open(zipPath, ZipArchiveMode.Create);

        // Logs from the last 3 days.
        var logDir = AgentLog.Directory;
        if (logDir is not null && Directory.Exists(logDir))
        {
            var cutoff = DateTime.Now.AddDays(-3);
            foreach (var f in Directory.GetFiles(logDir, "agent-*.log").Where(f => File.GetLastWriteTime(f) >= cutoff))
                AddFile(zip, f, $"logs/{Path.GetFileName(f)}");
        }

        // Diagnose report.
        try { var (report, _) = Diagnose.Build(args); AddText(zip, "diagnose.txt", report); }
        catch (Exception ex) { AddText(zip, "diagnose.txt", $"diagnose failed: {AgentLog.Describe(ex)}"); }

        // Redacted state.
        try
        {
            var cfg = Config.Load(args);
            AddText(zip, "state-redacted.json", RedactedState(AgentState.Load(cfg.StatePath)));
            foreach (var extra in new[] { "agent.health.json", "agent.watchdog.json" })
            {
                var p = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(cfg.StatePath)) ?? ".", extra);
                if (File.Exists(p)) AddFile(zip, p, extra);
            }
        }
        catch (Exception ex) { AddText(zip, "state-redacted.json", $"could not read state: {AgentLog.Describe(ex)}"); }

        AddText(zip, "about.txt",
            $"Agent {AgentInfo.Version}\nPC {Environment.MachineName}\nUser {Environment.UserName}\nWindows {Environment.OSVersion.VersionString}\n" +
            $"Created {DateTime.Now:yyyy-MM-dd HH:mm:ss} ({TimeZoneInfo.Local.Id})\nNo activity data, window titles, screenshots, tokens or keys are included.\n");
        return zipPath;
    }

    // The state without anything secret.
    internal static string RedactedState(AgentState s)
    {
        var copy = new
        {
            s.DeviceId,
            AgentToken = string.IsNullOrEmpty(s.AgentToken) ? null : "[removed]",
            EnrolledKey = string.IsNullOrEmpty(s.EnrolledKey) ? null : "[removed]",
            s.Claimed,
            s.Retired,
            s.LastReEnrolAt,
            LastPolicy = s.LastPolicy?.Describe(),
        };
        return JsonSerializer.Serialize(copy, new JsonSerializerOptions { WriteIndented = true });
    }

    private static void AddFile(ZipArchive zip, string path, string name)
    {
        try
        {
            // The log may be open for writing by the running agent: copy with shared read.
            using var src = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var dst = zip.CreateEntry(name, CompressionLevel.Optimal).Open();
            src.CopyTo(dst);
        }
        catch (Exception ex) { AddText(zip, name + ".error.txt", AgentLog.Describe(ex)); }
    }

    private static void AddText(ZipArchive zip, string name, string text)
    {
        using var w = new StreamWriter(zip.CreateEntry(name, CompressionLevel.Optimal).Open());
        w.Write(text);
    }
}
