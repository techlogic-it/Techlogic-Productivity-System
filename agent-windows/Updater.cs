using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;

namespace ProductivityAgent;

// F5: self-update. The heartbeat response offers { version, url, sha256 }.
//  1. Download next to the exe, check SHA-256 and the Authenticode signature
//     (valid, and signed by Techlogic). A failure is refused, logged and
//     reported on the next heartbeat (updateRefused).
//  2. Swap by rename: ProductivityAgent.exe -> ProductivityAgent.old.exe,
//     new file -> ProductivityAgent.exe. Windows allows renaming a running exe.
//  3. Start the old exe as an update guard, exit cleanly (final flush), and
//     start the new exe (--after-update waits for the single-instance mutex).
//  4. The new agent marks the update confirmed on its first accepted
//     heartbeat. If that has not happened within 10 minutes the guard (the
//     known-good old binary) stops the new agent, restores the old exe and
//     starts it; that agent reports updateRolledBack and never retries the
//     same version.
// Per-machine installs (Program Files, F7 MSI) are not writable by the user:
// those are updated by the customer's IT with the MSI instead.
internal static class Updater
{
    public const string ExeName = "ProductivityAgent.exe";
    public const string OldExeName = "ProductivityAgent.old.exe";
    public const string FailedExeName = "ProductivityAgent.failed.exe";
    private const string Publisher = "Techlogic";
    private static readonly TimeSpan GuardTimeout = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan RefusedRetry = TimeSpan.FromHours(6);

    private static int _busy;
    private static readonly Dictionary<string, DateTime> RefusedAt = new();
    private static (string version, string reason)? _unreportedRefusal;
    private static bool _loggedNotWritable;

    // Set when a swap is done; Main starts it after the final flush.
    public static string? LaunchAfterExit { get; private set; }

    // ── update file (agent.update.json next to the state) ──────────────────
    internal sealed class UpdateRecord
    {
        public string From { get; set; } = "";
        public string To { get; set; } = "";
        public string Status { get; set; } = "pending"; // pending | confirmed | rolled_back
        public DateTime StartedAt { get; set; }
        public DateTime? EndedAt { get; set; }
        public bool Reported { get; set; }
    }

    internal static string RecordPath(Config cfg) =>
        Path.Combine(Path.GetDirectoryName(Path.GetFullPath(cfg.StatePath)) ?? ".", "agent.update.json");

    internal static UpdateRecord? Read(Config cfg)
    {
        try { return File.Exists(RecordPath(cfg)) ? JsonSerializer.Deserialize<UpdateRecord>(File.ReadAllText(RecordPath(cfg))) : null; }
        catch { return null; }
    }

    private static void Write(Config cfg, UpdateRecord r)
    {
        var path = RecordPath(cfg);
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(r, new JsonSerializerOptions { WriteIndented = true }));
        File.Move(path + ".tmp", path, overwrite: true);
    }

    internal static string Plain(string v) => v.StartsWith("win-", StringComparison.OrdinalIgnoreCase) ? v[4..] : v;

    internal static bool IsNewer(string offered, string current) =>
        Version.TryParse(Plain(offered), out var a) && Version.TryParse(Plain(current).Split('-', '+')[0], out var b) && a > b;

    // Rollback allowed (server reason "rollback") or a normal upgrade.
    internal static bool ShouldInstall(string offered, string current, string? reason, UpdateRecord? last)
    {
        if (last is { Status: "rolled_back" } && string.Equals(last.To, Plain(offered), StringComparison.OrdinalIgnoreCase)) return false;
        if (reason == "rollback") return Version.TryParse(Plain(offered), out _) && !string.Equals(Plain(offered), Plain(current), StringComparison.OrdinalIgnoreCase);
        return IsNewer(offered, current);
    }

    // ── heartbeat hooks ────────────────────────────────────────────────────
    // Extra heartbeat fields: a rollback or refusal not yet reported.
    public static (string? rolledBack, object? refused) Pending(Config cfg)
    {
        var r = Read(cfg);
        var rolled = r is { Status: "rolled_back", Reported: false } ? r.To : null;
        var refused = _unreportedRefusal is { } x ? new { version = x.version, reason = x.reason } : null;
        return (rolled, refused);
    }

    // After an accepted heartbeat: confirm a pending update (we are running
    // it and the server took our heartbeat) and mark reports as delivered.
    public static void HeartbeatAccepted(Config cfg)
    {
        _unreportedRefusal = null;
        var r = Read(cfg);
        if (r is null) return;
        try
        {
            if (r.Status == "pending" && string.Equals(r.To, Plain(AgentInfo.Version), StringComparison.OrdinalIgnoreCase))
            {
                r.Status = "confirmed"; r.EndedAt = DateTime.UtcNow; Write(cfg, r);
                AgentLog.Info(LogCode.Update, $"update to {r.To} confirmed (heartbeat accepted)");
            }
            else if (r.Status == "rolled_back" && !r.Reported) { r.Reported = true; Write(cfg, r); }
        }
        catch (Exception ex) { AgentLog.Warn(LogCode.Update, "could not update agent.update.json", ex); }
    }

    public static void Offer(Config cfg, AgentState state, JsonElement offer, Action requestExit)
    {
        if (offer.ValueKind != JsonValueKind.Object) return;
        var version = offer.TryGetProperty("version", out var v) ? v.GetString() ?? "" : "";
        var url = offer.TryGetProperty("url", out var u) ? u.GetString() ?? "" : "";
        var sha = offer.TryGetProperty("sha256", out var s) ? s.GetString() ?? "" : "";
        var reason = offer.TryGetProperty("reason", out var rr) ? rr.GetString() : null;
        if (!ShouldInstall(version, AgentInfo.Version, reason, Read(cfg))) return;
        lock (RefusedAt) if (RefusedAt.TryGetValue(version, out var at) && DateTime.UtcNow - at < RefusedRetry) return;
        if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0) return;
        _ = Task.Run(async () =>
        {
            try { await Install(cfg, state, version, url, sha, requestExit); }
            catch (Exception ex) { AgentLog.Warn(LogCode.For(ex, LogCode.Update), $"update to {version} failed; will retry on a later heartbeat", ex); }
            finally { if (LaunchAfterExit is null) Interlocked.Exchange(ref _busy, 0); }
        });
    }

    private static async Task Install(Config cfg, AgentState state, string version, string url, string sha, Action requestExit)
    {
        var exe = Environment.ProcessPath ?? throw new InvalidOperationException("no process path");
        var dir = Path.GetDirectoryName(exe)!;
        if (!DirectoryWritable(dir))
        {
            if (!_loggedNotWritable) AgentLog.Info(LogCode.Update, $"update {version} available, but {dir} is not writable (per-machine install): IT updates this PC with the MSI");
            _loggedNotWritable = true;
            return;
        }
        AgentLog.Info(LogCode.Update, $"downloading update {version}");
        var download = Path.Combine(dir, $"ProductivityAgent-{Plain(version)}.download");
        using (var req = new HttpRequestMessage(HttpMethod.Get, url))
        using (var res = await AgentHttp.SendAsync(req, TimeSpan.FromMinutes(10)))
        {
            if (!res.IsSuccessStatusCode) throw new Exception($"download returned HTTP {(int)res.StatusCode}");
            await using var fs = File.Create(download);
            await res.Content.CopyToAsync(fs);
        }

        var problem = Verify(download, sha);
        if (problem is not null)
        {
            try { File.Delete(download); } catch { /* best effort */ }
            lock (RefusedAt) RefusedAt[version] = DateTime.UtcNow;
            _unreportedRefusal = (Plain(version), problem);
            AgentLog.Error(LogCode.UpdateRefused, $"update {version} refused: {problem}");
            return;
        }

        // Swap. Keep the current exe as .old (rollback and the guard).
        var old = Path.Combine(dir, OldExeName);
        try { if (File.Exists(old)) File.Delete(old); } catch (Exception ex) { throw new Exception($"previous {OldExeName} is in use ({ex.Message})"); }
        File.Move(exe, old);
        try { File.Move(download, exe); }
        catch { File.Move(old, exe); throw; }

        Write(cfg, new UpdateRecord { From = Plain(AgentInfo.Version), To = Plain(version), Status = "pending", StartedAt = DateTime.UtcNow });
        var args = CleanArgs(Environment.GetCommandLineArgs().Skip(1));
        Process.Start(new ProcessStartInfo(old, Join(args.Append("--update-guard"))) { UseShellExecute = false, WorkingDirectory = dir });
        AgentLog.Info(LogCode.Update, $"update {version} installed; restarting into it (previous version kept as {OldExeName})");
        LaunchAfterExit = exe;
        requestExit();
    }

    // Main calls this after the final flush.
    public static void LaunchIfPending(string[] args)
    {
        if (LaunchAfterExit is null) return;
        try { Process.Start(new ProcessStartInfo(LaunchAfterExit, Join(CleanArgs(args).Append("--after-update"))) { UseShellExecute = false }); }
        catch (Exception ex) { AgentLog.Error(LogCode.Update, "could not start the updated agent; the update guard will restore the previous one", ex); }
    }

    // ── verification ───────────────────────────────────────────────────────
    // null = good; otherwise why it was refused.
    internal static string? Verify(string path, string expectedSha256)
    {
        string actual;
        using (var f = File.OpenRead(path)) actual = Convert.ToHexString(SHA256.HashData(f));
        if (!string.Equals(actual, expectedSha256, StringComparison.OrdinalIgnoreCase))
            return $"SHA-256 mismatch (expected {Short(expectedSha256)}, got {Short(actual)}): the download was altered or incomplete";
#if DEBUG
        if (Environment.GetEnvironmentVariable("AGENT_TEST_SKIP_SIGNATURE") == "1") return null; // Debug builds only
#endif
        var trust = VerifyTrust(path);
        if (trust != 0) return $"Authenticode signature invalid (WinVerifyTrust 0x{trust:X8})";
        var signer = SignerName(path);
        if (signer is null || !signer.Contains(Publisher, StringComparison.OrdinalIgnoreCase))
            return $"signed by '{signer ?? "unknown"}', not {Publisher}";
        return null;
    }

    private static string Short(string h) => h.Length > 12 ? h[..12].ToLowerInvariant() + "..." : h.ToLowerInvariant();

    private static string? SignerName(string path)
    {
        try
        {
#pragma warning disable SYSLIB0057
            using var cert = new X509Certificate2(X509Certificate.CreateFromSignedFile(path));
#pragma warning restore SYSLIB0057
            return cert.GetNameInfo(X509NameType.SimpleName, false);
        }
        catch { return null; }
    }

    private static readonly Guid GenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WintrustFileInfo
    {
        public uint cbStruct;
        [MarshalAs(UnmanagedType.LPWStr)] public string pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WintrustData
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData, pSIPClientData;
        public uint dwUIChoice, fdwRevocationChecks, dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData, pwszURLReference;
        public uint dwProvFlags, dwUIContext;
        public IntPtr pSignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid action, ref WintrustData data);

    private static int VerifyTrust(string path)
    {
        var file = new WintrustFileInfo { cbStruct = (uint)Marshal.SizeOf<WintrustFileInfo>(), pcwszFilePath = path };
        var pFile = Marshal.AllocHGlobal(Marshal.SizeOf<WintrustFileInfo>());
        try
        {
            Marshal.StructureToPtr(file, pFile, false);
            var data = new WintrustData
            {
                cbStruct = (uint)Marshal.SizeOf<WintrustData>(),
                dwUIChoice = 2, // WTD_UI_NONE
                fdwRevocationChecks = 0, // WTD_REVOKE_NONE: no network stall behind proxies
                dwUnionChoice = 1, // WTD_CHOICE_FILE
                pFile = pFile,
                dwProvFlags = 0x1000, // WTD_CACHE_ONLY_URL_RETRIEVAL
            };
            return WinVerifyTrust(IntPtr.Zero, GenericVerifyV2, ref data);
        }
        finally
        {
            Marshal.DestroyStructure<WintrustFileInfo>(pFile);
            Marshal.FreeHGlobal(pFile);
        }
    }

    // ── update guard (runs from the old exe) ───────────────────────────────
    public static int RunGuard(string[] args)
    {
        var cfg = Config.Load(CleanArgs(args).ToArray());
        var timeout = GuardTimeout;
#if DEBUG
        if (int.TryParse(Environment.GetEnvironmentVariable("AGENT_TEST_UPDATE_GUARD_SEC"), out var sec) && sec > 0) timeout = TimeSpan.FromSeconds(sec);
#endif
        var self = Environment.ProcessPath!;
        var dir = Path.GetDirectoryName(self)!;
        var exe = Path.Combine(dir, ExeName);
        var deadline = DateTime.UtcNow + timeout;
        AgentLog.Info(LogCode.Update, $"update guard: waiting up to {timeout.TotalMinutes:0.#} min for the new version to confirm a heartbeat");
        while (DateTime.UtcNow < deadline)
        {
            var r = Read(cfg);
            if (r is null || r.Status != "pending") { AgentLog.Info(LogCode.Update, $"update guard: update {r?.Status ?? "record gone"}, exiting"); return 0; }
            Thread.Sleep(5000);
        }
        var rec = Read(cfg);
        if (rec is null || rec.Status != "pending") return 0;

        AgentLog.Error(LogCode.Update, $"update guard: {rec.To} never confirmed a heartbeat; rolling back to {rec.From}");
        foreach (var p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(ExeName)))
        {
            try
            {
                if (p.SessionId == Process.GetCurrentProcess().SessionId && string.Equals(p.MainModule?.FileName, exe, StringComparison.OrdinalIgnoreCase))
                { ProcessGuard.Unprotect(p); p.Kill(); p.WaitForExit(10_000); }
            }
            catch { /* exited or not ours */ }
        }
        try
        {
            File.Move(exe, Path.Combine(dir, FailedExeName), overwrite: true);
            File.Copy(self, exe, overwrite: true);
            rec.Status = "rolled_back"; rec.EndedAt = DateTime.UtcNow; rec.Reported = false;
            Write(cfg, rec);
            Process.Start(new ProcessStartInfo(exe, Join(CleanArgs(args).Append("--after-update"))) { UseShellExecute = false, WorkingDirectory = dir });
            AgentLog.Warn(LogCode.Update, $"rolled back to {rec.From}; it will report the failure and not retry {rec.To}");
            return 0;
        }
        catch (Exception ex)
        {
            AgentLog.Error(LogCode.Update, "rollback failed; the watchdog will keep trying to start the agent", ex);
            return 1;
        }
    }

    // ── helpers ────────────────────────────────────────────────────────────
    internal static IEnumerable<string> CleanArgs(IEnumerable<string> args) =>
        args.Where(a => !a.Equals("--update-guard", StringComparison.OrdinalIgnoreCase) && !a.Equals("--after-update", StringComparison.OrdinalIgnoreCase));

    private static string Join(IEnumerable<string> args) =>
        string.Join(' ', args.Select(a => a.Length > 0 && !a.Any(char.IsWhiteSpace) && !a.Contains('"') ? a : "\"" + a.Replace("\"", "\\\"") + "\""));

    private static bool DirectoryWritable(string dir)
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
}
