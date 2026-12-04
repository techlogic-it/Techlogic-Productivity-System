// PT-116: tamper resistance for the per-machine install. The agent runs as
// the signed-in user, so by default that user can end it in Task Manager.
// When it runs from Program Files (admin install), it narrows its own process
// permissions: SYSTEM and Administrators keep full control, everyone else may
// only see that it is running. "End task" then fails with Access denied for a
// standard user. Our watchdog (same user) restores the permissions first when
// it has to restart a frozen agent: the process owner may always do that,
// which also means this is a deterrent, not a lock against a determined user
// with tools. Stopping it still shows on the portal as a silent PC.

using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace ProductivityAgent;

internal static class ProcessGuard
{
    // SYSTEM and Administrators: all access. Everyone: query limited info + synchronize.
    internal const string ProtectedSddl = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x101000;;;WD)";
    internal static string OpenSddl(string userSid) => $"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{userSid})";

    public static bool IsPerMachineInstall()
    {
        var exe = Environment.ProcessPath ?? "";
        var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        return !string.IsNullOrEmpty(pf) && exe.StartsWith(pf, StringComparison.OrdinalIgnoreCase);
    }

    public static void ProtectSelfIfPerMachine()
    {
        if (!IsPerMachineInstall()) return;
        if (Apply(GetCurrentProcess(), ProtectedSddl)) AgentLog.Info(LogCode.Startup, "process protected: standard users cannot end the agent");
    }

    // Tests: protect another process we own.
    internal static bool Protect(Process p)
    {
        var h = OpenProcess(WRITE_DAC, false, p.Id);
        if (h == IntPtr.Zero) return false;
        try { return Apply(h, ProtectedSddl); } finally { CloseHandle(h); }
    }

    // Before the watchdog or updater ends an agent: give the owner full access back.
    public static void Unprotect(Process p)
    {
        try
        {
            var sid = WindowsIdentity.GetCurrent().User?.Value;
            if (sid is null) return;
            var h = OpenProcess(WRITE_DAC, false, p.Id);
            if (h == IntPtr.Zero) return;
            try { Apply(h, OpenSddl(sid)); } finally { CloseHandle(h); }
        }
        catch { /* not ours or already gone: Kill will report it */ }
    }

    private static bool Apply(IntPtr process, string sddl)
    {
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out var sd, out _)) return false;
        try { return SetKernelObjectSecurity(process, DACL_SECURITY_INFORMATION, sd); }
        finally { LocalFree(sd); }
    }

    private const uint DACL_SECURITY_INFORMATION = 0x4;
    private const uint WRITE_DAC = 0x40000;
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr h);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool SetKernelObjectSecurity(IntPtr handle, uint info, IntPtr sd);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint revision, out IntPtr sd, out uint size);
}
