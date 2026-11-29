using System.Text.RegularExpressions;

namespace ProductivityAgent;

// Story B2: decides when a window-title change inside the same app starts a
// new activity segment (a different browser tab, document or email).
//  - Volatile parts are stripped before comparing: unread counters "(3)",
//    "[2]", clocks "12:34" / "1:02:03", and "•"/"*" unsaved markers.
//  - A new title must be seen on 2 samples in a row before it counts, so
//    loading titles and titles that change every second create no segments.
//  - Segments shorter than 10 s are never split off.
internal sealed class TitleTracker
{
    public static readonly TimeSpan MinSegment = TimeSpan.FromSeconds(10);
    private const int StableSamples = 2;

    private static readonly Regex[] Volatile =
    {
        new(@"^\s*[\(\[]\d+\+?[\)\]]\s*", RegexOptions.Compiled),     // "(3) Inbox", "[12] Slack"
        new(@"\b\d{1,2}:\d{2}(:\d{2})?\b", RegexOptions.Compiled),   // clocks and timers
        new(@"[•●*]+", RegexOptions.Compiled),                        // unsaved / unread markers
        new(@"\s+", RegexOptions.Compiled),
    };

    public static string Normalize(string? title)
    {
        if (string.IsNullOrWhiteSpace(title)) return "";
        var s = title;
        for (var i = 0; i < Volatile.Length - 1; i++) s = Volatile[i].Replace(s, " ");
        return Volatile[^1].Replace(s, " ").Trim().ToLowerInvariant();
    }

    private string? _candidate;       // normalized title waiting to become stable
    private string? _candidateRaw;
    private DateTime _candidateSince;
    private int _candidateCount;

    public void Reset() { _candidate = null; _candidateRaw = null; _candidateCount = 0; }

    // Called each sample while the app and idle state are unchanged. Returns
    // (split time, new raw title) when the open segment should end and a new
    // one with the new title should begin at that time; otherwise null.
    public (DateTime at, string? title)? Observe(string? segmentTitle, DateTime segmentStart, string? title, DateTime now)
    {
        var cur = Normalize(segmentTitle);
        var next = Normalize(title);
        if (next == cur || next.Length == 0) { Reset(); return null; }

        if (next == _candidate) _candidateCount++;
        else { _candidate = next; _candidateRaw = title; _candidateSince = now; _candidateCount = 1; }

        if (_candidateCount < StableSamples) return null;
        // Never split off a segment shorter than 10 s: if the old one is too
        // young, split at its 10 s mark once that has passed.
        var at = _candidateSince - segmentStart < MinSegment ? segmentStart + MinSegment : _candidateSince;
        if (now < at) return null;
        var result = (at, _candidateRaw);
        Reset();
        return result;
    }
}
