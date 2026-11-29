using System.Drawing;

namespace ProductivityAgent;

// Story A12: a notification-area icon so employees can see that monitoring is
// active and whether it works, reopen the Work Tracker after closing it, and
// collect diagnostics for support (I3). Shown in both modes; the company can
// hide it (policy showTrayIcon, H5).
internal sealed class TrayIcon : IDisposable
{
    private readonly NotifyIcon _icon;
    private readonly ToolStripMenuItem _status = new() { Enabled = false };
    private readonly ToolStripMenuItem _lastUpload = new() { Enabled = false };
    private readonly ToolStripMenuItem _openTracker = new("Open Work Tracker");
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 10_000 };
    private readonly Func<Agent?> _agent;
    private readonly PolicyHolder _policy;

    public TrayIcon(Func<Agent?> agent, PolicyHolder policy, Action openTracker, string[] args)
    {
        _agent = agent; _policy = policy;
        var menu = new ContextMenuStrip();
        menu.Items.Add(_status);
        menu.Items.Add(_lastUpload);
        menu.Items.Add(new ToolStripSeparator());
        _openTracker.Click += (_, __) => openTracker();
        menu.Items.Add(_openTracker);
        var copy = new ToolStripMenuItem("Copy diagnostics to the desktop");
        copy.Click += (_, __) => Task.Run(() =>
        {
            try
            {
                var path = SupportBundle.Create(args, Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
                _icon!.ShowBalloonTip(5000, "Techlogic Productivity", $"Diagnostics saved to {Path.GetFileName(path)} on your desktop. Send it to support.", ToolTipIcon.Info);
            }
            catch (Exception ex) { AgentLog.Warn(LogCode.Startup, "tray: could not create the support bundle", ex); }
        });
        menu.Items.Add(copy);

        Icon icon;
        try { icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath ?? "") ?? SystemIcons.Application; }
        catch { icon = SystemIcons.Application; }
        _icon = new NotifyIcon { Icon = icon, ContextMenuStrip = menu, Visible = policy.Current.ShowTrayIcon };
        _icon.MouseClick += (_, e) => { if (e.Button == MouseButtons.Left && _policy.Current.WorkTrackerEnabled) openTracker(); };
        _timer.Tick += (_, __) => Refresh();
        _timer.Start();
        Refresh();
    }

    public void ApplyPolicy(Policy p)
    {
        _icon.Visible = p.ShowTrayIcon;
        Refresh();
    }

    public void Refresh()
    {
        var a = _agent();
        var (status, detail) = a is null ? ("Starting", "") : a.TrayStatus(DateTime.Now);
        _status.Text = $"Status: {status}";
        _lastUpload.Text = detail;
        _openTracker.Visible = _policy.Current.WorkTrackerEnabled;
        var tip = $"Techlogic Productivity: {status}";
        _icon.Text = tip.Length > 127 ? tip[..127] : tip;
    }

    public void Dispose()
    {
        _timer.Dispose();
        _icon.Visible = false;
        _icon.Dispose();
    }

    // Pure, for tests: the status line shown in the tooltip and menu.
    internal static (string status, string detail) Describe(DeviceMode mode, bool notMonitored, bool enrolled, DateTime? lastUploadLocal, DateTime? offlineSinceLocal)
    {
        var last = lastUploadLocal is { } lu ? $"Last upload {lu:HH:mm}" : "No upload yet";
        if (mode == DeviceMode.Retired) return ("Retired by your company", last);
        if (mode == DeviceMode.Disabled) return ("Paused by your company", last);
        if (notMonitored) return ("Not monitored (licence or account)", last);
        if (!enrolled) return ("Connecting", last);
        if (offlineSinceLocal is { } off) return ($"Offline since {off:HH:mm}", last);
        return ("Connected", last);
    }
}
