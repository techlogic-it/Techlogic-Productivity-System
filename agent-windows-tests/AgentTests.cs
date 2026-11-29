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
