using System.Security.Cryptography;
using System.Text;

namespace ProductivityAgent;

// DPAPI helpers (stories H1, H3). Data is encrypted for the signed-in Windows
// user on this PC (DataProtectionScope.CurrentUser): copying the file to
// another user or another PC makes it unreadable.
internal static class Secure
{
    private const string Prefix = "dp1:";
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("TechlogicProductivity/v1");

    public static bool IsProtected(string? value) => value is not null && value.StartsWith(Prefix, StringComparison.Ordinal);

    public static string Protect(string plain)
    {
        var bytes = ProtectedData.Protect(Encoding.UTF8.GetBytes(plain), Entropy, DataProtectionScope.CurrentUser);
        return Prefix + Convert.ToBase64String(bytes);
    }

    // Null when the value cannot be decrypted (another user or PC, damaged).
    public static string? Unprotect(string value)
    {
        if (!IsProtected(value)) return value;
        try
        {
            var bytes = ProtectedData.Unprotect(Convert.FromBase64String(value[Prefix.Length..]), Entropy, DataProtectionScope.CurrentUser);
            return Encoding.UTF8.GetString(bytes);
        }
        catch (Exception ex) when (ex is CryptographicException or FormatException) { return null; }
    }
}
