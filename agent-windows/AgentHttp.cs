using System.Net;
using System.Net.Http;

namespace ProductivityAgent;

// One HTTP client for the whole process (story A5).
//  - Uses the Windows proxy settings (or HTTP(S)_PROXY if set) and sends the
//    signed-in user's Windows credentials to the proxy, so NTLM/Kerberos
//    authenticating proxies work with no configuration.
//  - Connections are pooled and recycled every 5 minutes: no socket leak on a
//    PC that runs for weeks, and DNS changes are picked up.
//  - Every request has its own timeout: 30 s for API calls, 60 s for uploads.
//  - Network failures are raised as AgentNetworkException with a stable kind
//    (proxy_auth_required, dns_failure, tls_error, ...) so the log tells
//    support exactly what went wrong instead of a generic "offline".
internal static class AgentHttp
{
    public static readonly TimeSpan ApiTimeout = TimeSpan.FromSeconds(30);
    public static readonly TimeSpan UploadTimeout = TimeSpan.FromSeconds(60);

    public static readonly string UserAgent = $"TechlogicProductivityAgent/{AgentInfo.Version}";

    public static readonly HttpClient Client = Create();

    private static HttpClient Create()
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = true, // Proxy left null = system proxy (HttpClient.DefaultProxy)
            DefaultProxyCredentials = CredentialCache.DefaultCredentials,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
            MaxConnectionsPerServer = 4,
            ConnectTimeout = TimeSpan.FromSeconds(15),
            AutomaticDecompression = DecompressionMethods.All,
        };
        // Per-request timeouts are applied in SendAsync, so the client-wide one is off.
        var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
        client.DefaultRequestHeaders.UserAgent.ParseAdd(UserAgent);
        return client;
    }

    public static async Task<HttpResponseMessage> SendAsync(HttpRequestMessage req, TimeSpan? timeout = null)
    {
        var limit = timeout ?? ApiTimeout;
        // H4: the server rate-limited us; do not call again before it said so.
        var until = RetryNotBefore;
        if (until is { } u && DateTimeOffset.UtcNow < u)
            throw new AgentNetworkException(NetErrorKind.RateLimited, $"rate_limited: server asked to wait until {u.ToLocalTime():HH:mm:ss} ({Host(req)})");
        using var cts = new CancellationTokenSource(limit);
        HttpResponseMessage res;
        try
        {
            res = await Client.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token);
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
            throw new AgentNetworkException(NetErrorKind.Timeout, $"timeout: no response from {Host(req)} within {limit.TotalSeconds:0}s");
        }
        catch (HttpRequestException ex)
        {
            var kind = Classify(ex);
            throw new AgentNetworkException(kind, $"{Describe(kind)} ({Host(req)})", ex);
        }

        // Plain-HTTP proxies answer 407 as a normal response; HTTPS ones fail the
        // CONNECT tunnel and land in Classify above. Treat both the same.
        if (res.StatusCode == HttpStatusCode.ProxyAuthenticationRequired)
        {
            res.Dispose();
            throw new AgentNetworkException(NetErrorKind.ProxyAuthRequired, $"{Describe(NetErrorKind.ProxyAuthRequired)} ({Host(req)})");
        }
        if (res.StatusCode == HttpStatusCode.TooManyRequests)
        {
            var wait = RetryDelay(res.Headers.RetryAfter, DateTimeOffset.UtcNow);
            RetryNotBefore = DateTimeOffset.UtcNow + wait;
            res.Dispose();
            throw new AgentNetworkException(NetErrorKind.RateLimited, $"rate_limited: HTTP 429 from {Host(req)}, waiting {wait.TotalSeconds:0}s");
        }
        return res;
    }

    // H4: when the next request may go out after a 429 (null = no limit).
    private static DateTimeOffset? _retryNotBefore;
    private static readonly object RetryLock = new();
    public static DateTimeOffset? RetryNotBefore
    {
        get { lock (RetryLock) return _retryNotBefore; }
        set { lock (RetryLock) _retryNotBefore = value; }
    }

    // Retry-After as seconds or an HTTP date; 60 s when absent; 1 s to 1 h,
    // plus up to 10% jitter so a site's PCs do not return in step.
    internal static TimeSpan RetryDelay(System.Net.Http.Headers.RetryConditionHeaderValue? header, DateTimeOffset now, double jitter01 = -1)
    {
        var d = header?.Delta ?? (header?.Date is { } at ? at - now : TimeSpan.FromSeconds(60));
        if (d < TimeSpan.FromSeconds(1)) d = TimeSpan.FromSeconds(1);
        if (d > TimeSpan.FromHours(1)) d = TimeSpan.FromHours(1);
        var j = jitter01 < 0 ? Random.Shared.NextDouble() : jitter01;
        return d + TimeSpan.FromMilliseconds(d.TotalMilliseconds * 0.1 * j);
    }

    public static string Classify(HttpRequestException ex)
    {
        if (ex.StatusCode == HttpStatusCode.ProxyAuthenticationRequired) return NetErrorKind.ProxyAuthRequired;
        return ex.HttpRequestError switch
        {
            HttpRequestError.ProxyTunnelError => ex.Message.Contains("407") ? NetErrorKind.ProxyAuthRequired : NetErrorKind.ProxyError,
            HttpRequestError.NameResolutionError => NetErrorKind.DnsFailure,
            HttpRequestError.SecureConnectionError => NetErrorKind.TlsError,
            HttpRequestError.ConnectionError => NetErrorKind.ConnectionFailed,
            _ => NetErrorKind.NetworkError,
        };
    }

    private static string Describe(string kind) => kind switch
    {
        NetErrorKind.ProxyAuthRequired => "proxy_auth_required: the proxy rejected this user's Windows credentials (HTTP 407)",
        NetErrorKind.ProxyError => "proxy_error: the proxy could not open a connection to the server",
        NetErrorKind.DnsFailure => "dns_failure: the server name could not be resolved",
        NetErrorKind.TlsError => "tls_error: the secure connection failed (certificate or TLS inspection)",
        NetErrorKind.ConnectionFailed => "connection_failed: the server or proxy refused or dropped the connection",
        _ => "network_error",
    };

    private static string Host(HttpRequestMessage req) => req.RequestUri?.Host ?? "server";

    // Logged once at startup so support can see the route without asking the customer.
    public static string DescribeRoute(string serverUrl)
    {
        try
        {
            var uri = new Uri(serverUrl);
            var proxy = HttpClient.DefaultProxy;
            if (proxy.IsBypassed(uri)) return $"direct to {uri.Host}";
            var via = proxy.GetProxy(uri);
            return via is null || via == uri ? $"direct to {uri.Host}" : $"via proxy {via.Host}:{via.Port} to {uri.Host}";
        }
        catch (Exception ex) { return $"route unknown ({ex.GetType().Name})"; }
    }
}

internal static class NetErrorKind
{
    public const string ProxyAuthRequired = "proxy_auth_required";
    public const string ProxyError = "proxy_error";
    public const string DnsFailure = "dns_failure";
    public const string TlsError = "tls_error";
    public const string ConnectionFailed = "connection_failed";
    public const string Timeout = "timeout";
    public const string NetworkError = "network_error";
    public const string RateLimited = "rate_limited"; // H4: HTTP 429
}

internal sealed class AgentNetworkException : Exception
{
    public string Kind { get; }

    public AgentNetworkException(string kind, string message, Exception? inner = null) : base(message, inner) { Kind = kind; }

    // Log code for this failure, e.g. PROXY_AUTH_REQUIRED.
    public string Code => Kind.ToUpperInvariant();
}
