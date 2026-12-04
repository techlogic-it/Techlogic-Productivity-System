using System.Net;
using ProductivityAgent;
using Xunit;

public class TitleTrackerTests
{
    [Theory]
    [InlineData("(3) Inbox - Outlook", "inbox - outlook")]
    [InlineData("[12] Slack | general", "slack | general")]
    [InlineData("Build running 12:34:56 - Chrome", "build running - chrome")]
    [InlineData("● report.docx - Word", "report.docx - word")]
    public void Normalize_strips_volatile_parts(string title, string expected) => Assert.Equal(expected, TitleTracker.Normalize(title));

    [Fact]
    public void New_title_needs_two_samples_and_ten_seconds()
    {
        var t = new TitleTracker();
        var start = new DateTime(2026, 11, 30, 10, 0, 0, DateTimeKind.Utc);
        Assert.Null(t.Observe("GitHub", start, "YouTube", start.AddSeconds(20)));
        var split = t.Observe("GitHub", start, "YouTube", start.AddSeconds(25));
        Assert.NotNull(split);
        Assert.Equal(start.AddSeconds(20), split!.Value.at);
        Assert.Equal("YouTube", split.Value.title);
    }

    [Fact]
    public void Title_changing_every_sample_never_splits()
    {
        var t = new TitleTracker();
        var start = DateTime.UtcNow;
        for (var i = 1; i < 20; i++) Assert.Null(t.Observe("Build 0", start, $"Build {i}", start.AddSeconds(i * 5)));
    }

    [Fact]
    public void Counter_change_does_not_split()
    {
        var t = new TitleTracker();
        var start = DateTime.UtcNow;
        Assert.Null(t.Observe("(3) Inbox", start, "(4) Inbox", start.AddSeconds(30)));
        Assert.Null(t.Observe("(3) Inbox", start, "(4) Inbox", start.AddSeconds(35)));
    }
}

public class SpoolTests
{
    [Fact]
    public void RemoveFirst_keeps_lines_appended_after_reading()
    {
        var path = Path.Combine(Path.GetTempPath(), $"spool-{Guid.NewGuid()}.jsonl");
        try
        {
            Event E(string id) => new() { clientEventId = id, processName = "X.EXE", startTime = "2026-11-30T10:00:00Z", endTime = "2026-11-30T10:00:05Z", durationSec = 5 };
            Spool.Append(path, new[] { E("a"), E("b"), E("c") });
            var read = Spool.ReadAll(path);
            Spool.Append(path, new[] { E("d") }); // arrives during the upload
            Spool.RemoveFirst(path, read.Count);
            Assert.Equal(new[] { "d" }, Spool.ReadAll(path).Select(e => e.clientEventId));
            Spool.RemoveFirst(path, 1);
            Assert.False(File.Exists(path));
        }
        finally { if (File.Exists(path)) File.Delete(path); }
    }

    [Fact]
    public void Corrupt_lines_are_skipped()
    {
        var path = Path.Combine(Path.GetTempPath(), $"spool-{Guid.NewGuid()}.jsonl");
        try
        {
            File.WriteAllLines(path, new[] { "{not json", "{\"clientEventId\":\"ok\",\"processName\":\"A\"}" });
            Assert.Single(Spool.ReadAll(path));
        }
        finally { File.Delete(path); }
    }
}

public class DeviceAuthTests
{
    [Theory]
    [InlineData(401, "{\"code\":\"token_invalid\"}", "token_invalid")]
    [InlineData(403, "{\"code\":\"device_disabled\"}", "device_disabled")]
    [InlineData(410, "{\"code\":\"device_retired\"}", "device_retired")]
    [InlineData(401, "not json", "token_invalid")]
    [InlineData(403, "", "device_disabled")]
    [InlineData(410, null, "device_retired")]
    public void Code_from_body_or_status(int status, string? body, string expected) =>
        Assert.Equal(expected, DeviceAuth.CodeFor((HttpStatusCode)status, body));

    [Theory]
    [InlineData(200)]
    [InlineData(500)]
    [InlineData(404)]
    public void Other_statuses_are_not_auth_refusals(int status) => Assert.Null(DeviceAuth.CodeFor((HttpStatusCode)status, "{}"));
}

public class NetworkErrorTests
{
    [Fact]
    public void Proxy_407_is_classified()
    {
        var ex = new HttpRequestException("Proxy auth", null, HttpStatusCode.ProxyAuthenticationRequired);
        Assert.Equal(NetErrorKind.ProxyAuthRequired, AgentHttp.Classify(ex));
        Assert.Equal("PROXY_AUTH_REQUIRED", new AgentNetworkException(NetErrorKind.ProxyAuthRequired, "x").Code);
    }

    [Fact]
    public void Dns_and_tls_are_classified()
    {
        Assert.Equal(NetErrorKind.DnsFailure, AgentHttp.Classify(new HttpRequestException(HttpRequestError.NameResolutionError, "no host")));
        Assert.Equal(NetErrorKind.TlsError, AgentHttp.Classify(new HttpRequestException(HttpRequestError.SecureConnectionError, "tls")));
        Assert.Equal(NetErrorKind.ConnectionFailed, AgentHttp.Classify(new HttpRequestException(HttpRequestError.ConnectionError, "refused")));
    }
}

public class VersionTests
{
    [Fact]
    public void Version_has_expected_shape() => Assert.Matches(@"^win-\d+\.\d+\.\d+$", AgentInfo.Version);

    [Fact]
    public void Version_comes_from_the_assembly() =>
        Assert.Equal("win-" + typeof(AgentInfo).Assembly.GetName().Version!.ToString(3), AgentInfo.Version);
}

public class ReliableSpoolTests
{
    private static Event E(string id, DateTime start) => new() { clientEventId = id, processName = "X.EXE", startTime = start.ToString("O"), endTime = start.AddSeconds(5).ToString("O"), durationSec = 5 };
    private static string NewPath() => Path.Combine(Path.GetTempPath(), $"spool-{Guid.NewGuid()}.jsonl");

    [Fact]
    public void RemoveIds_removes_only_confirmed_events()
    {
        var path = NewPath();
        try
        {
            var now = DateTime.UtcNow;
            Spool.Append(path, new[] { E("a", now), E("b", now), E("c", now) });
            Spool.RemoveIds(path, new HashSet<string> { "a", "c" });
            Assert.Equal(new[] { "b" }, Spool.ReadAll(path).Select(e => e.clientEventId));
            Assert.False(File.Exists(path + ".tmp"));
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Old_events_are_dropped_after_14_days()
    {
        var path = NewPath();
        try
        {
            Spool.Append(path, new[] { E("old", DateTime.UtcNow.AddDays(-15)), E("new", DateTime.UtcNow) });
            Assert.Equal(1, Spool.EnforceLimits(path, Spool.MaxBytes, Spool.MaxAge));
            Assert.Equal(new[] { "new" }, Spool.ReadAll(path).Select(e => e.clientEventId));
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Size_cap_drops_oldest_first()
    {
        var path = NewPath();
        try
        {
            var now = DateTime.UtcNow;
            Spool.Append(path, Enumerable.Range(0, 100).Select(i => E($"e{i}", now.AddSeconds(i))));
            var dropped = Spool.EnforceLimits(path, 5_000, Spool.MaxAge);
            var left = Spool.ReadAll(path);
            Assert.True(dropped > 0);
            Assert.True(new FileInfo(path).Length <= 5_000);
            Assert.Equal("e99", left[^1].clientEventId); // newest kept
            Assert.Equal(100 - dropped, left.Count);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Confirmed_ids_use_accepted_and_rejected_lists()
    {
        var sent = new[] { E("a", DateTime.UtcNow), E("b", DateTime.UtcNow), E("c", DateTime.UtcNow) };
        using var doc = System.Text.Json.JsonDocument.Parse("{\"accepted\":[\"a\"],\"rejected\":[{\"id\":\"b\",\"reason\":\"bad\"}]}");
        Assert.Equal(new HashSet<string> { "a", "b" }, Agent.ConfirmedIds(doc.RootElement, sent));
    }

    [Fact]
    public void Old_servers_without_lists_confirm_the_whole_batch()
    {
        var sent = new[] { E("a", DateTime.UtcNow), E("b", DateTime.UtcNow) };
        using var doc = System.Text.Json.JsonDocument.Parse("{\"acceptedEvents\":2}");
        Assert.Equal(2, Agent.ConfirmedIds(doc.RootElement, sent).Count);
    }
}

public class HangMonitorTests
{
    [Fact]
    public void Loop_past_its_limit_is_reported()
    {
        HangMonitor.ResetForTests();
        HangMonitor.Watch("sample", () => 25_000);
        var start = AgentClock.AwakeMs;
        Assert.Null(HangMonitor.Check(start + 20_000));
        var stalled = HangMonitor.Check(start + 26_000);
        Assert.NotNull(stalled);
        Assert.Equal("sample", stalled!.Value.loop);
    }

    [Fact]
    public void A_beat_resets_the_clock()
    {
        HangMonitor.ResetForTests();
        HangMonitor.Watch("upload", () => 1_000);
        HangMonitor.Beat("upload");
        Assert.Null(HangMonitor.Check(AgentClock.AwakeMs + 500));
    }
}

public class SupportBundleTests
{
    [Fact]
    public void Bundle_contains_no_token_key_or_title()
    {
        var dir = Path.Combine(Path.GetTempPath(), $"bundle-{Guid.NewGuid()}");
        Directory.CreateDirectory(dir);
        try
        {
            var statePath = Path.Combine(dir, "agent.state.json");
            const string token = "SECRET-TOKEN-123";
            const string key = "SECRET-KEY-456";
            new AgentState { DeviceId = "dev-1", AgentToken = token, EnrolledKey = key }.Save(statePath);
            var spool = Path.Combine(dir, "agent.spool.jsonl");
            File.WriteAllText(spool, "{\"clientEventId\":\"a\",\"windowTitle\":\"Payroll - CONFIDENTIAL\"}" + Environment.NewLine);
            var cfgPath = Path.Combine(dir, "c.json");
            File.WriteAllText(cfgPath, $"{{\"serverUrl\":\"http://127.0.0.1:9\",\"enrollmentKey\":\"{key}\",\"statePath\":\"{statePath.Replace("\\", "/")}\",\"spoolPath\":\"{spool.Replace("\\", "/")}\"}}");
            var zipPath = SupportBundle.Create(new[] { "--config", cfgPath }, dir);
            using var zip = System.IO.Compression.ZipFile.OpenRead(zipPath);
            Assert.Contains(zip.Entries, e => e.FullName == "diagnose.txt");
            Assert.Contains(zip.Entries, e => e.FullName == "state-redacted.json");
            foreach (var e in zip.Entries)
            {
                using var r = new StreamReader(e.Open());
                var text = r.ReadToEnd();
                Assert.DoesNotContain(token, text);
                Assert.DoesNotContain(key, text);
                Assert.DoesNotContain("CONFIDENTIAL", text);
            }
        }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }
}

public class ProtectedStateTests
{
    [Fact]
    public void Token_and_key_are_encrypted_on_disk_and_read_back()
    {
        var path = Path.Combine(Path.GetTempPath(), $"state-{Guid.NewGuid()}.json");
        try
        {
            new AgentState { DeviceId = "d1", AgentToken = "TOKEN-PLAIN-123", EnrolledKey = "KEY-PLAIN-456" }.Save(path);
            var text = File.ReadAllText(path);
            Assert.DoesNotContain("TOKEN-PLAIN-123", text);
            Assert.DoesNotContain("KEY-PLAIN-456", text);
            Assert.Contains("dp1:", text);
            var back = AgentState.Load(path);
            Assert.Equal("TOKEN-PLAIN-123", back.AgentToken);
            Assert.Equal("KEY-PLAIN-456", back.EnrolledKey);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Plain_text_state_from_an_older_version_is_migrated()
    {
        var path = Path.Combine(Path.GetTempPath(), $"state-{Guid.NewGuid()}.json");
        try
        {
            File.WriteAllText(path, "{\"DeviceId\":\"d1\",\"AgentToken\":\"OLD-PLAIN-TOKEN\"}");
            var s = AgentState.Load(path);
            Assert.Equal("OLD-PLAIN-TOKEN", s.AgentToken);
            Assert.DoesNotContain("OLD-PLAIN-TOKEN", File.ReadAllText(path));
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Undecryptable_token_is_treated_as_missing()
    {
        var path = Path.Combine(Path.GetTempPath(), $"state-{Guid.NewGuid()}.json");
        try
        {
            File.WriteAllText(path, "{\"DeviceId\":\"d1\",\"AgentToken\":\"dp1:bm90LXJlYWxseS1kcGFwaQ==\"}");
            Assert.Null(AgentState.Load(path).AgentToken);
        }
        finally { File.Delete(path); }
    }
}

public class EncryptedSpoolTests
{
    [Fact]
    public void Window_titles_are_not_readable_in_the_spool_file()
    {
        var path = Path.Combine(Path.GetTempPath(), $"spool-{Guid.NewGuid()}.jsonl");
        try
        {
            Spool.Append(path, new[] { new Event { clientEventId = "a", processName = "EXCEL.EXE", windowTitle = "Salaries 2026 - CONFIDENTIAL", startTime = DateTime.UtcNow.ToString("O"), endTime = DateTime.UtcNow.ToString("O") } });
            var raw = File.ReadAllText(path);
            Assert.DoesNotContain("CONFIDENTIAL", raw);
            Assert.DoesNotContain("EXCEL", raw);
            Assert.StartsWith("dp1:", raw);
            Assert.Equal("Salaries 2026 - CONFIDENTIAL", Spool.ReadAll(path)[0].windowTitle);
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void Plain_lines_from_older_versions_are_read_and_re_encrypted_on_rewrite()
    {
        var path = Path.Combine(Path.GetTempPath(), $"spool-{Guid.NewGuid()}.jsonl");
        try
        {
            File.WriteAllLines(path, new[] { "{\"clientEventId\":\"old\",\"windowTitle\":\"OLD TITLE\"}", "{\"clientEventId\":\"gone\",\"windowTitle\":\"x\"}" });
            Assert.Equal(2, Spool.ReadAll(path).Count);
            Spool.RemoveIds(path, new HashSet<string> { "gone" });
            Assert.DoesNotContain("OLD TITLE", File.ReadAllText(path));
            Assert.Equal("old", Spool.ReadAll(path)[0].clientEventId);
        }
        finally { File.Delete(path); }
    }
}

public class TrayStatusTests
{
    [Fact]
    public void Offline_shows_the_time_it_went_offline()
    {
        var (status, detail) = TrayIcon.Describe(DeviceMode.Active, false, true, new DateTime(2026, 11, 30, 10, 30, 0), new DateTime(2026, 11, 30, 10, 42, 0));
        Assert.Equal("Offline since 10:42", status);
        Assert.Equal("Last upload 10:30", detail);
    }

    [Theory]
    [InlineData(0, false, true, "Connected")]
    [InlineData(0, true, true, "Not monitored (licence or account)")]
    [InlineData(1, false, true, "Paused by your company")]
    [InlineData(0, false, false, "Connecting")]
    public void States(int mode, bool notMonitored, bool enrolled, string expected) =>
        Assert.Equal(expected, TrayIcon.Describe((DeviceMode)mode, notMonitored, enrolled, null, null).status);
}

public class ScreenshotExclusionTests
{
    [Fact]
    public void Excluded_app_or_keyword_blocks_the_capture()
    {
        var p = new Policy { ScreenshotExcludedApps = new() { "KEEPASS.EXE" }, ScreenshotExcludedKeywords = new() { "Online Banking" } };
        Assert.True(p.ExcludesFromScreenshot("KeePass.exe", "Database"));
        Assert.True(p.ExcludesFromScreenshot("CHROME.EXE", "HSBC online banking - Chrome"));
        Assert.False(p.ExcludesFromScreenshot("EXCEL.EXE", "Budget"));
        Assert.False(new Policy().ExcludesFromScreenshot("KEEPASS.EXE", null));
    }
}

public class RetryAfterTests
{
    private static readonly DateTimeOffset Now = new(2026, 11, 30, 10, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Seconds_date_missing_and_caps()
    {
        Assert.Equal(TimeSpan.FromSeconds(120), AgentHttp.RetryDelay(new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromSeconds(120)), Now, 0));
        Assert.Equal(TimeSpan.FromSeconds(30), AgentHttp.RetryDelay(new System.Net.Http.Headers.RetryConditionHeaderValue(Now.AddSeconds(30)), Now, 0));
        Assert.Equal(TimeSpan.FromSeconds(60), AgentHttp.RetryDelay(null, Now, 0));
        Assert.Equal(TimeSpan.FromHours(1), AgentHttp.RetryDelay(new System.Net.Http.Headers.RetryConditionHeaderValue(TimeSpan.FromHours(5)), Now, 0));
        Assert.Equal(TimeSpan.FromSeconds(1), AgentHttp.RetryDelay(new System.Net.Http.Headers.RetryConditionHeaderValue(Now.AddSeconds(-10)), Now, 0));
        Assert.Equal(TimeSpan.FromSeconds(66), AgentHttp.RetryDelay(null, Now, 1));
    }
}

public class UpdaterTests
{
    [Fact]
    public void Install_rules()
    {
        Assert.True(Updater.ShouldInstall("0.9.1", "win-0.9.0", "update", null));
        Assert.False(Updater.ShouldInstall("0.9.0", "win-0.9.0", "update", null));
        Assert.False(Updater.ShouldInstall("0.8.9", "win-0.9.0", "update", null));
        Assert.True(Updater.ShouldInstall("0.8.9", "win-0.9.0", "rollback", null)); // server-directed downgrade
        var rolled = new Updater.UpdateRecord { From = "0.9.0", To = "0.9.1", Status = "rolled_back" };
        Assert.False(Updater.ShouldInstall("0.9.1", "win-0.9.0", "update", rolled)); // never retry a failed version
        Assert.True(Updater.ShouldInstall("0.9.2", "win-0.9.0", "update", rolled));
        Assert.True(Updater.IsNewer("0.10.0", "win-0.9.9"));
    }

    [Fact]
    public void Tampered_or_unsigned_download_is_refused()
    {
        var f = Path.GetTempFileName();
        try
        {
            File.WriteAllBytes(f, new byte[] { 1, 2, 3 });
            Assert.Contains("SHA-256 mismatch", Updater.Verify(f, new string('0', 64)));
            var sha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(new byte[] { 1, 2, 3 }));
            Assert.Contains("Authenticode", Updater.Verify(f, sha)); // right hash, but not signed
        }
        finally { File.Delete(f); }
    }

    [Fact]
    public void Guard_flags_are_not_passed_on() =>
        Assert.Equal(new[] { "--config", "c.json" }, Updater.CleanArgs(new[] { "--config", "c.json", "--update-guard", "--after-update" }).ToArray());
}

public class MachineConfigTests
{
    [Fact]
    public void Msi_registry_values_are_the_fallback()
    {
        var reg = new Dictionary<string, string> { ["ServerUrl"] = "https://msi.example/", ["EnrollmentKey"] = "msi-key", ["ClaimCode"] = "C1" };
        var exeDir = Path.GetTempPath();
        var cfg = Config.Load(Array.Empty<string>(), n => reg.GetValueOrDefault(n), exeDir);
        Assert.Equal("https://msi.example", cfg.ServerUrl);
        Assert.Equal("msi-key", cfg.EnrollmentKey);
        Assert.Equal("C1", cfg.ClaimCode);
        var cli = Config.Load(new[] { "--server", "https://cli.example", "--key", "k2" }, n => reg.GetValueOrDefault(n), exeDir);
        Assert.Equal("https://cli.example", cli.ServerUrl); // command line still wins
        Assert.Equal("k2", cli.EnrollmentKey);
        Assert.Throws<Exception>(() => Config.Load(Array.Empty<string>(), _ => null, exeDir));
    }

    [Fact]
    public void Data_goes_to_local_app_data_when_the_exe_folder_is_not_writable()
    {
        var local = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TechlogicProductivity");
        var pf = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Techlogic", "Productivity");
        Assert.Equal(local, Config.DefaultDataDir(pf, _ => true)); // Program Files, even if writable (admin)
        Assert.Equal(local, Config.DefaultDataDir(@"D:\ReadOnly", _ => false));
        Assert.Equal(@"C:\Users\x\AppData\Local\TechlogicProductivity", Config.DefaultDataDir(@"C:\Users\x\AppData\Local\TechlogicProductivity", _ => true));
    }
}

public class OfficeHoursTests
{
    private static Policy P(string mode = "IGNORE") => new()
    {
        OutsideHours = mode, OfficeStart = "09:00", OfficeEnd = "17:00",
        WorkingDays = new() { 1, 2, 3, 4, 5 }, Timezone = "Europe/London",
    };
    private static DateTime Utc(string iso) => DateTime.Parse(iso, null, System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal);

    [Theory]
    [InlineData("2026-12-01T09:00:00Z", true)]   // Tuesday, GMT
    [InlineData("2026-12-01T08:59:00Z", false)]
    [InlineData("2026-12-01T17:00:00Z", false)]  // end is exclusive
    [InlineData("2026-12-05T12:00:00Z", false)]  // Saturday
    [InlineData("2026-07-01T08:30:00Z", true)]   // 09:30 BST
    public void Inside_follows_days_hours_and_zone(string iso, bool inside) => Assert.Equal(inside, OfficeHours.IsInside(Utc(iso), P()));

    [Fact]
    public void Only_ignore_pauses_and_bad_settings_never_pause()
    {
        var evening = Utc("2026-12-01T20:00:00Z");
        Assert.True(P().PausedOutsideHours(evening));
        Assert.False(P("OVERTIME").PausedOutsideHours(evening));
        var bad = P(); bad.Timezone = "Nowhere/Nothing";
        Assert.False(bad.PausedOutsideHours(evening));
        bad = P(); bad.OfficeStart = "nine";
        Assert.False(bad.PausedOutsideHours(evening));
    }
}

public class ScreenshotWindowTests
{
    private static DateTime Utc(string iso) => DateTime.Parse(iso, null, System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal);

    [Theory]
    [InlineData("2026-12-01T19:30:00Z", true)]
    [InlineData("2026-12-01T20:00:00Z", false)]
    [InlineData("2026-12-02T02:00:00Z", false)]
    [InlineData("2026-12-05T12:00:00Z", false)] // Saturday
    public void Window_follows_times_and_working_days(string iso, bool inside)
    {
        var p = new Policy { ScreenshotStart = "08:00", ScreenshotEnd = "20:00", WorkingDays = new() { 1, 2, 3, 4, 5 }, Timezone = "Europe/London" };
        Assert.Equal(inside, p.InScreenshotWindow(Utc(iso)));
    }

    [Fact]
    public void No_window_means_always() => Assert.True(new Policy().InScreenshotWindow(Utc("2026-12-02T02:00:00Z")));
}

public class JiggleDetectorTests
{
    private static readonly DateTime T0 = new(2026, 12, 4, 10, 0, 0, DateTimeKind.Utc);

    // One sample every 5 s for 5 minutes. pos(i) and input(i) describe each sample.
    private static bool Run(Func<int, (int x, int y)> pos, Func<int, bool> input)
    {
        var d = new JiggleDetector();
        for (var i = 0; i <= 60; i++) { var (x, y) = pos(i); d.Observe(T0.AddSeconds(5 * i), x, y, input(i)); }
        return d.Suspected(T0.AddSeconds(300), 300);
    }

    [Fact]
    public void Jiggler_wobbling_in_a_small_box_is_suspected() =>
        Assert.True(Run(i => (500 + (i % 2) * 3, 400), _ => true));

    [Fact]
    public void Typing_without_moving_the_mouse_is_not() =>
        Assert.False(Run(_ => (500, 400), _ => true));

    [Fact]
    public void Real_mouse_use_across_the_screen_is_not() =>
        Assert.False(Run(i => (100 + i * 20, 300 + i * 5), _ => true));

    [Fact]
    public void A_click_or_keypress_without_movement_clears_it() =>
        Assert.False(Run(i => i == 30 ? (500 + (29 % 2) * 3, 400) : (500 + (i % 2) * 3, 400), _ => true));

    [Fact]
    public void Not_enough_history_is_not_suspected()
    {
        var d = new JiggleDetector();
        for (var i = 0; i <= 10; i++) d.Observe(T0.AddSeconds(5 * i), 500 + (i % 2) * 3, 400, true);
        Assert.False(d.Suspected(T0.AddSeconds(50), 300));
    }
}

public class BrowserPolicyTests
{
    [Fact]
    public void Our_entries_are_replaced_and_the_customers_kept_in_order()
    {
        var existing = new[] { "gambling.com", "youtube.com", "old.example" };
        var merged = BrowserPolicy.Merge(existing, previouslyOurs: new[] { "youtube.com", "old.example" }, ours: new[] { "youtube.com", "tiktok.com" });
        Assert.Equal(new[] { "gambling.com", "youtube.com", "tiktok.com" }, merged);
    }

    [Fact]
    public void Turning_blocking_off_removes_only_ours()
    {
        var merged = BrowserPolicy.Merge(new[] { "gambling.com", "youtube.com" }, new[] { "youtube.com" }, Array.Empty<string>());
        Assert.Equal(new[] { "gambling.com" }, merged);
    }

    [Fact]
    public void Firefox_gets_match_patterns_for_the_site_and_its_subdomains()
    {
        var firefox = BrowserPolicy.Browsers.Single(b => b.Key.Contains("Firefox"));
        Assert.Equal(new[] { "*://youtube.com/*", "*://*.youtube.com/*" }, firefox.Patterns("youtube.com"));
    }
}

public class ProcessGuardTests
{
    [Fact]
    public void Protected_descriptor_is_valid_and_keeps_admins_and_system()
    {
        Assert.StartsWith("D:P", ProcessGuard.ProtectedSddl);
        Assert.Contains("(A;;GA;;;SY)", ProcessGuard.ProtectedSddl);
        Assert.Contains("(A;;GA;;;BA)", ProcessGuard.ProtectedSddl);
        var sd = new System.Security.AccessControl.RawSecurityDescriptor(ProcessGuard.ProtectedSddl);
        Assert.Equal(3, sd.DiscretionaryAcl!.Count);
        var open = new System.Security.AccessControl.RawSecurityDescriptor(ProcessGuard.OpenSddl("S-1-5-21-1-2-3-1001"));
        Assert.Equal(3, open.DiscretionaryAcl!.Count);
    }

    [Fact]
    public void Not_protected_when_running_from_a_user_folder() => Assert.False(ProcessGuard.IsPerMachineInstall());

    [Fact]
    public void A_protected_process_cannot_be_ended_by_its_owner_until_unprotected()
    {
        if (new System.Security.Principal.WindowsPrincipal(System.Security.Principal.WindowsIdentity.GetCurrent()).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator))
            return; // an elevated test run is an admin, who is allowed by design
        using var child = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe", "/c ping -n 30 127.0.0.1 >nul") { CreateNoWindow = true, UseShellExecute = false })!;
        try
        {
            Assert.True(ProcessGuard.Protect(child));
            Assert.ThrowsAny<Exception>(() => System.Diagnostics.Process.GetProcessById(child.Id).Kill());
            ProcessGuard.Unprotect(child);
            System.Diagnostics.Process.GetProcessById(child.Id).Kill();
            Assert.True(child.WaitForExit(5000));
        }
        finally { try { ProcessGuard.Unprotect(child); child.Kill(); } catch { } }
    }
}
