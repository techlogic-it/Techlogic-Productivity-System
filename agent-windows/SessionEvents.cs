using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace ProductivityAgent;

// Session events (story C1): sign-in, sign-out, lock, unlock, sleep, wake,
// shutdown, remote connect/disconnect and agent start/stop. Same JSON shape
// as the server's sessionEvents (types validated by C2).
internal sealed class SessionEventRecord
{
    public string clientEventId { get; set; } = "";
    public string type { get; set; } = "";
    public string occurredAt { get; set; } = "";
}

internal static class SessionType
{
    public const string Login = "LOGIN";
    public const string Logout = "LOGOUT";
    public const string Lock = "LOCK";
    public const string Unlock = "UNLOCK";
    public const string Shutdown = "SHUTDOWN";
    public const string Sleep = "SLEEP";
    public const string Wake = "WAKE";
    public const string RemoteConnect = "REMOTE_CONNECT";
    public const string RemoteDisconnect = "REMOTE_DISCONNECT";
    public const string AgentStart = "AGENT_START";
    public const string AgentStop = "AGENT_STOP";
}

internal static class SessionInfo
{
    // Stable id for an event that may be recorded more than once (e.g. LOGIN
    // on every agent restart within the same Windows session): the server
    // de-duplicates on clientEventId.
    public static string StableId(string seed)
    {
        var hash = MD5.HashData(Encoding.UTF8.GetBytes(seed));
        return new Guid(hash).ToString();
    }

    [DllImport("wtsapi32.dll", EntryPoint = "WTSQuerySessionInformationW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool WTSQuerySessionInformation(IntPtr server, int sessionId, int infoClass, out IntPtr buffer, out int bytes);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr memory);

    private const int WTS_CURRENT_SESSION = -1;
    private const int WTSSessionInfo = 24;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WTSINFO
    {
        public int State;
        public int SessionId;
        public int IncomingBytes, OutgoingBytes, IncomingFrames, OutgoingFrames, IncomingCompressedBytes, OutgoingCompressedBytes;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string WinStationName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 17)] public string Domain;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 21)] public string UserName;
        public long ConnectTime, DisconnectTime, LastInputTime, LogonTime, CurrentTime;
    }

    // When the current Windows user signed in, or null if unknown.
    public static DateTime? LogonTimeUtc()
    {
        try
        {
            if (!WTSQuerySessionInformation(IntPtr.Zero, WTS_CURRENT_SESSION, WTSSessionInfo, out var buf, out _)) return null;
            try
            {
                var info = Marshal.PtrToStructure<WTSINFO>(buf);
                if (info.LogonTime <= 0) return null;
                var t = DateTime.FromFileTimeUtc(info.LogonTime);
                // Sanity check: a sign-in in the future or before 2020 means the call misbehaved.
                return t > DateTime.UtcNow.AddMinutes(5) || t.Year < 2020 ? null : t;
            }
            finally { WTSFreeMemory(buf); }
        }
        catch { return null; }
    }
}
