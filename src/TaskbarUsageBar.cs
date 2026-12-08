using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;

namespace AdeNext;

sealed record TaskbarRuntimeStatus(
    bool Enabled,
    bool Visible,
    string Mode,
    int VisibleProviderCount,
    string? HiddenReason,
    Rectangle Bounds,
    Rectangle TaskbarBounds,
    int ObstacleCount,
    IReadOnlyList<TaskbarObstacle> Obstacles);

sealed class TaskbarUsageBar : Form
{
    const int WS_EX_TOPMOST = 0x00000008;
    const int WS_EX_TOOLWINDOW = 0x00000080;
    const int WS_EX_LAYERED = 0x00080000;
    const int WS_EX_NOACTIVATE = 0x08000000;
    const int WM_MOUSEACTIVATE = 0x0021;
    const int MA_NOACTIVATE = 3;
    const byte AC_SRC_OVER = 0x00;
    const byte AC_SRC_ALPHA = 0x01;
    const int ULW_ALPHA = 0x00000002;

    [StructLayout(LayoutKind.Sequential)]
    struct NativeSize { public int cx, cy; }

    [StructLayout(LayoutKind.Sequential, Pack = 1)]
    struct BlendFunction
    {
        public byte BlendOp;
        public byte BlendFlags;
        public byte SourceConstantAlpha;
        public byte AlphaFormat;
    }

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool UpdateLayeredWindow(
        IntPtr hwnd, IntPtr hdcDst, ref Native.Point pptDst, ref NativeSize psize,
        IntPtr hdcSrc, ref Native.Point pptSrc, uint crKey, ref BlendFunction pblend, uint dwFlags);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("gdi32.dll", SetLastError = true)] static extern IntPtr CreateCompatibleDC(IntPtr hDC);
    [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteDC(IntPtr hDC);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hDC, IntPtr hObject);
    [DllImport("gdi32.dll", SetLastError = true)] static extern bool DeleteObject(IntPtr hObject);

    readonly string root;
    readonly string dataDir;
    readonly bool preview;
    readonly IReadOnlyList<UsageRow> rows;
    readonly TaskbarSettings settings;
    readonly string? monitorChoice;
    readonly Dictionary<string, string> palette;
    readonly string fontFamily;
    readonly ContextMenuStrip sharedMenu;
    readonly Func<string, string> tooltipForProvider;
    readonly Action reloadData;
    readonly Action onRuntimeChanged;
    readonly UsageRefresher refresher;
    readonly ToolTip tip = new() { ShowAlways = true };
    readonly System.Windows.Forms.Timer debounceTimer = new() { Interval = 320 };

    readonly Color fgColor, secondaryColor, mutedColor, progressColor, attentionColor;
    // 투명 작업 표시줄 위에서 알파 합성되는 중립 반투명 요소(호버 알약·구분선·진행 트랙).
    // 기본 상태의 alpha=1 채움은 육안으로 완전히 투명하면서 Win32 마우스 히트 테스트(클릭·호버·툴팁)를 전체 막대에 유지한다.
    static readonly Color IdleHitFill = Color.FromArgb(1, 0, 0, 0);
    static readonly Color DarkHoverFill = Color.FromArgb(26, 255, 255, 255);
    static readonly Color DarkHoverBorder = Color.FromArgb(36, 255, 255, 255);
    static readonly Color DarkDividerColor = Color.FromArgb(52, 255, 255, 255);
    static readonly Color DarkTrackColor = Color.FromArgb(46, 255, 255, 255);
    // Windows 밝은 작업 표시줄(SystemUsesLightTheme=1)에서는 어두운 잉크·트랙으로 전환해 가독성을 유지한다.
    static readonly Color LightFgColor = Color.FromArgb(24, 28, 36);
    static readonly Color LightSecondaryColor = Color.FromArgb(52, 60, 74);
    static readonly Color LightMutedColor = Color.FromArgb(84, 94, 110);
    static readonly Color LightProgressColor = Color.FromArgb(37, 99, 210);
    static readonly Color LightAttentionColor = Color.FromArgb(180, 83, 9);
    static readonly Color LightHoverFill = Color.FromArgb(20, 0, 0, 0);
    static readonly Color LightHoverBorder = Color.FromArgb(32, 0, 0, 0);
    static readonly Color LightDividerColor = Color.FromArgb(46, 0, 0, 0);
    static readonly Color LightTrackColor = Color.FromArgb(42, 0, 0, 0);
    bool lightTaskbar;
    Font labelFont = null!, rowFont = null!, pctFont = null!, measureLabel = null!, measureRow = null!, measurePct = null!;
    float scale = 1f;

    IReadOnlyDictionary<string, UsageReading> readings;
    IReadOnlySet<string> readErrors;
    readonly List<(Rectangle Rect, string Provider)> providerRects = [];
    readonly List<string> textOverflow = [];

    TaskbarProbeWorker? probeWorker;
    TaskbarHost.WinEventDelegate? winEventCallback;
    IntPtr fgEventHook, objEventHook;
    uint hookedExplorerPid;
    int consecutiveUnreliableProbes;
    uint taskbarCreatedMsg;
    bool appBarRegistered;
    bool appBarFullscreen;
    bool userHidden;
    bool hovered;
    string? hoveredProvider;
    IntPtr lastTrayHwnd;
    TaskbarSnapshot? lastSnapshot;
    TaskbarPlacementResult lastPlacement = new(false, Rectangle.Empty, TaskbarRenderMode.Full, 0, "initializing");
    TaskbarUsagePopup? popup;
    long lastPopupClosedTick;
    string? lastRuntimeSignature;

    // 논리 픽셀 기준 치수. 48px 작업 표시줄 안에서 위아래 4px 여유를 두어 40px 알약 형태로 앉힌다.
    const int LogicalBarHeight = 40;
    const int LogicalMargin = 8;
    const int LogicalBarWidth = 34;

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            if (!preview) cp.ExStyle |= WS_EX_TOPMOST | WS_EX_LAYERED;
            return cp;
        }
    }

    internal bool UserHidden => userHidden;
    internal TaskbarRenderMode CurrentMode => lastPlacement.Mode;
    internal int VisibleProviderCount => lastPlacement.VisibleProviderCount;
    internal IReadOnlyList<string> PreviewTextOverflow => textOverflow;

    internal TaskbarUsageBar(
        string root,
        string dataDir,
        IReadOnlyList<UsageRow> rows,
        IReadOnlyDictionary<string, UsageReading> initialReadings,
        IReadOnlySet<string> initialReadErrors,
        TaskbarSettings settings,
        string? monitorChoice,
        Dictionary<string, string> palette,
        string fontFamily,
        ContextMenuStrip sharedMenu,
        Func<string, string> tooltipForProvider,
        Action reloadData,
        Action onRuntimeChanged,
        bool preview = false,
        float previewScale = 1f,
        TaskbarRenderMode previewMode = TaskbarRenderMode.Full,
        int? previewVisibleProviders = null)
    {
        this.root = root;
        this.dataDir = dataDir;
        this.preview = preview;
        this.rows = rows;
        this.readings = initialReadings;
        this.readErrors = initialReadErrors;
        this.settings = settings;
        this.monitorChoice = monitorChoice;
        this.palette = palette;
        this.fontFamily = fontFamily;
        this.sharedMenu = sharedMenu;
        this.tooltipForProvider = tooltipForProvider;
        this.reloadData = reloadData;
        this.onRuntimeChanged = onRuntimeChanged;
        refresher = new(root, dataDir);
        // 팝업이 닫힌 뒤에 새로고침이 끝나도 최신 사용량 파일을 UI 스레드에서 즉시 다시 읽는다.
        if (!preview) refresher.RefreshCompleted += _ =>
        {
            if (IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke((Action)(() => { if (!IsDisposed) { try { reloadData(); } catch { } } })); }
            catch (InvalidOperationException) { }
        };

        fgColor = Oklch.Parse(palette["foreground"]);
        secondaryColor = Oklch.Parse(palette["secondary"]);
        mutedColor = Oklch.Parse(palette["muted"]);
        progressColor = Oklch.Parse(palette["progress"]);
        attentionColor = Oklch.Parse(palette["attention"]);

        Text = "ADE Next 사용량";
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = !preview;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        DoubleBuffered = true;
        BackColor = Color.Black;
        ForeColor = fgColor;

        var screen = preview ? WidgetScreen.Pick(null) : WidgetScreen.Pick(monitorChoice);
        ApplyScale(preview ? previewScale : screen.Scale);

        if (preview)
        {
            var count = Math.Clamp(previewVisibleProviders ?? rows.Count, 1, Math.Max(1, rows.Count));
            var width = MeasureLogicalWidth(previewMode, count);
            lastPlacement = new(true, new Rectangle(0, 0, S(width), S(LogicalBarHeight)), previewMode, count, null);
            ClientSize = lastPlacement.Bounds.Size;
            return;
        }

        if (!preview) lightTaskbar = IsSystemLightTaskbar();
        taskbarCreatedMsg = TaskbarHost.RegisterWindowMessage("TaskbarCreated");
        debounceTimer.Tick += (_, _) => { debounceTimer.Stop(); TriggerProbe(); };

        MouseEnter += (_, _) => { hovered = true; Cursor = Cursors.Hand; Redraw(); };
        MouseLeave += (_, _) => { hovered = false; hoveredProvider = null; Cursor = Cursors.Default; Redraw(); };
        MouseMove += (_, e) => UpdateHoverTooltip(e.Location);
        MouseDown += OnBarMouseDown;

        // 숨긴 채 핸들을 만들어 AppBar 콜백과 TaskbarCreated를 수신할 수 있게 준비한다.
        CreateControl();
        appBarRegistered = TaskbarHost.RegisterAppBarCallback(Handle);
        InstallWinEventHooks();
        probeWorker = new TaskbarProbeWorker(screen, OnProbeSnapshot);
        probeWorker.RequestProbe(screen, appBarFullscreen, resetCache: true);
    }

    int S(int logical) => (int)Math.Round(logical * scale, MidpointRounding.AwayFromZero);

    void ApplyScale(float factor)
    {
        Font[] old = [labelFont, rowFont, pctFont, measureLabel, measureRow, measurePct];
        scale = factor;
        Font Make(float px, FontStyle style, float f) => new(fontFamily, MathF.Floor(px * f), style, GraphicsUnit.Pixel);
        labelFont = Make(12, FontStyle.Bold, scale);
        rowFont = Make(11, FontStyle.Regular, scale);
        pctFont = Make(11, FontStyle.Bold, scale);
        measureLabel = Make(12, FontStyle.Bold, 1f);
        measureRow = Make(11, FontStyle.Regular, 1f);
        measurePct = Make(11, FontStyle.Bold, 1f);
        foreach (var f in old) f?.Dispose();
    }

    void InstallWinEventHooks()
    {
        winEventCallback = OnWinEvent;
        fgEventHook = TaskbarHost.SetWinEventHook(
            TaskbarHost.EVENT_SYSTEM_FOREGROUND, TaskbarHost.EVENT_SYSTEM_FOREGROUND,
            IntPtr.Zero, winEventCallback, 0, 0,
            TaskbarHost.WINEVENT_OUTOFCONTEXT | TaskbarHost.WINEVENT_SKIPOWNPROCESS);
    }

    // 작업 표시줄 오브젝트 훅은 Explorer 프로세스에만 한정해 타 앱 커서·스크롤 이벤트 부하를 없앤다.
    void EnsureExplorerHook(IntPtr trayHwnd)
    {
        if (trayHwnd == IntPtr.Zero || winEventCallback is null) return;
        TaskbarHost.GetWindowThreadProcessId(trayHwnd, out var pid);
        if (pid == 0 || pid == hookedExplorerPid) return;
        if (objEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(objEventHook); objEventHook = IntPtr.Zero; }
        hookedExplorerPid = pid;
        objEventHook = TaskbarHost.SetWinEventHook(
            TaskbarHost.EVENT_OBJECT_SHOW, TaskbarHost.EVENT_OBJECT_LOCATIONCHANGE,
            IntPtr.Zero, winEventCallback, pid, 0,
            TaskbarHost.WINEVENT_OUTOFCONTEXT | TaskbarHost.WINEVENT_SKIPOWNPROCESS);
    }

    void OnWinEvent(IntPtr hook, uint eventType, IntPtr hwnd, int idObject, int idChild, uint thread, uint time)
    {
        if (IsDisposed || !IsHandleCreated) return;
        // 창 수준 이벤트(OBJID_WINDOW = 0)만 받아 크로스 프로세스 노이즈를 최소화한다.
        if (eventType != TaskbarHost.EVENT_SYSTEM_FOREGROUND && idObject != 0) return;

        if (eventType == TaskbarHost.EVENT_SYSTEM_FOREGROUND)
        {
            if (Visible && lastTrayHwnd != IntPtr.Zero && !appBarFullscreen && lastPlacement.Visible)
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, lastTrayHwnd);
            ScheduleDebouncedProbe();
            return;
        }
        if (eventType is TaskbarHost.EVENT_OBJECT_SHOW or TaskbarHost.EVENT_OBJECT_HIDE or TaskbarHost.EVENT_OBJECT_REORDER or TaskbarHost.EVENT_OBJECT_LOCATIONCHANGE)
        {
            if (hwnd == lastTrayHwnd && Visible && !appBarFullscreen && lastPlacement.Visible)
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, lastTrayHwnd);
            ScheduleDebouncedProbe();
        }
    }

    void ScheduleDebouncedProbe()
    {
        if (IsDisposed || !IsHandleCreated) return;
        debounceTimer.Stop();
        debounceTimer.Start();
    }

    internal void TriggerProbe(bool resetCache = false)
    {
        if (preview || IsDisposed) return;
        var screen = WidgetScreen.Pick(monitorChoice);
        probeWorker?.RequestProbe(screen, appBarFullscreen, resetCache);
    }

    internal void ToggleUserVisible()
    {
        userHidden = !userHidden;
        if (userHidden) ClosePopup();
        if (lastSnapshot is not null) ApplySnapshot(lastSnapshot);
        else TriggerProbe();
    }

    internal void UpdateUsage(IReadOnlyDictionary<string, UsageReading> nextReadings, IReadOnlySet<string> nextErrors)
    {
        readings = nextReadings;
        readErrors = nextErrors;
        popup?.UpdateUsage(nextReadings, nextErrors);
        if (preview) { Invalidate(); return; }
        if (lastSnapshot is not null) ApplySnapshot(lastSnapshot);
        ScheduleDebouncedProbe();
        Redraw();
    }

    internal TaskbarRuntimeStatus CurrentStatus()
    {
        var obs = lastSnapshot is not null
            ? TaskbarLayout.FilterReliableObstacles(lastSnapshot.Obstacles, lastSnapshot.TaskbarRect)
            : [];
        return new(
            settings.Enabled && !userHidden,
            lastPlacement.Visible && Visible,
            lastPlacement.Mode.ToString().ToLowerInvariant(),
            lastPlacement.VisibleProviderCount,
            lastPlacement.HiddenReason,
            lastPlacement.Bounds,
            lastSnapshot?.TaskbarRect ?? Rectangle.Empty,
            obs.Count,
            obs);
    }

    void OnProbeSnapshot(TaskbarSnapshot snapshot)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke((Action)(() => { if (!IsDisposed) ApplySnapshot(snapshot); })); }
        catch (InvalidOperationException) { }
    }

    void ApplySnapshot(TaskbarSnapshot snapshot)
    {
        lastSnapshot = snapshot;
        lastTrayHwnd = snapshot.TaskbarHwnd;
        EnsureExplorerHook(snapshot.TaskbarHwnd);

        // UIA 일시 실패 1회에는 이전 정상 배치를 유지하고, 2회 연속 실패할 때만 숨긴다.
        if (snapshot.TaskbarVisible && !snapshot.FullscreenActive)
        {
            if (snapshot.ExplorerLayoutReliable) consecutiveUnreliableProbes = 0;
            else if (++consecutiveUnreliableProbes < 2 && lastPlacement.Visible) return;
        }
        else consecutiveUnreliableProbes = 0;

        var screen = WidgetScreen.Pick(monitorChoice);
        var scaleChanged = Math.Abs(screen.Scale - scale) > 0.001f;
        if (scaleChanged) ApplyScale(screen.Scale);
        var nextLightTaskbar = IsSystemLightTaskbar();
        var themeChanged = nextLightTaskbar != lightTaskbar;
        lightTaskbar = nextLightTaskbar;

        var barHeightPx = Math.Min(S(LogicalBarHeight), Math.Max(20, snapshot.TaskbarRect.Height - S(6)));
        var fullWidthPx = S(MeasureLogicalWidth(TaskbarRenderMode.Full, rows.Count));
        var compactWidths = new int[rows.Count];
        for (var c = 1; c <= rows.Count; c++)
            compactWidths[c - 1] = S(MeasureLogicalWidth(TaskbarRenderMode.Compact, c));

        var request = new TaskbarPlacementRequest(
            TaskbarRect: snapshot.TaskbarRect,
            Enabled: settings.Enabled,
            UserHidden: userHidden,
            FullscreenActive: snapshot.FullscreenActive,
            TaskbarVisible: snapshot.TaskbarVisible,
            ProviderCount: rows.Count,
            PreferredSide: settings.Position,
            OffsetPx: S(settings.Offset),
            MarginPx: S(LogicalMargin),
            BarHeightPx: barHeightPx,
            FullWidthPx: fullWidthPx,
            CompactWidthsByCount: compactWidths,
            Obstacles: snapshot.Obstacles,
            ExplorerLayoutReliable: snapshot.ExplorerLayoutReliable,
            CurrentBounds: lastPlacement.Visible ? Bounds : null,
            CurrentMode: lastPlacement.Visible ? lastPlacement.Mode : null,
            CurrentVisibleCount: lastPlacement.Visible ? lastPlacement.VisibleProviderCount : 0);

        var result = TaskbarLayout.Solve(request);
        var boundsChanged = Bounds != result.Bounds || result.Visible != lastPlacement.Visible ||
            result.Mode != lastPlacement.Mode || result.VisibleProviderCount != lastPlacement.VisibleProviderCount;
        lastPlacement = result;

        if (!result.Visible)
        {
            hovered = false;
            hoveredProvider = null;
            ClosePopup();
            if (Visible) Hide();
        }
        else
        {
            if (!Visible)
            {
                Bounds = result.Bounds;
                Show();
                TaskbarHost.PlaceAboveTaskbar(Handle, snapshot.TaskbarHwnd, result.Bounds, show: true);
                PresentLayered(result.Bounds);
            }
            else if (boundsChanged || scaleChanged || themeChanged)
            {
                TaskbarHost.PlaceAboveTaskbar(Handle, snapshot.TaskbarHwnd, result.Bounds, show: false);
                PresentLayered(result.Bounds);
            }
            else
            {
                TaskbarHost.KeepZOrderAboveTaskbar(Handle, snapshot.TaskbarHwnd);
            }
        }

        // runtime.json은 실제 배치·표시 상태나 장애물 구간이 바뀔 때만 갱신한다.
        var obstacleSig = string.Join(",", snapshot.Obstacles
            .OrderBy(o => o.Source, StringComparer.Ordinal)
            .ThenBy(o => o.Left)
            .ThenBy(o => o.Right)
            .Select(o => $"{o.Source}:{o.Left}-{o.Right}"));
        var sig = $"{result.Visible}|{result.Mode}|{result.HiddenReason}|{result.Bounds}|{snapshot.TaskbarRect}|{obstacleSig}";
        if (sig != lastRuntimeSignature)
        {
            lastRuntimeSignature = sig;
            onRuntimeChanged();
        }
    }

    void OnBarMouseDown(object? sender, MouseEventArgs e)
    {
        if (e.Button == MouseButtons.Right)
        {
            ClosePopup();
            // 컨텍스트 메뉴는 명시적 우클릭 시에만 포그라운드를 잡아 바깥 클릭 닫힘이 정상 동작하게 한다.
            TaskbarHost.SetForegroundWindow(Handle);
            sharedMenu.Show(Cursor.Position);
            return;
        }
        if (e.Button != MouseButtons.Left) return;
        if (popup is not null && !popup.IsDisposed)
        {
            ClosePopup();
            return;
        }
        // 팝업이 방금 Deactivate로 닫힌 직후(250ms 이내)의 막대 클릭은 닫기 의도로 보고 다시 열지 않는다.
        if (Environment.TickCount64 - lastPopupClosedTick < 250) return;
        OpenPopup();
    }

    void OpenPopup()
    {
        if (rows.Count == 0) return;
        var screen = WidgetScreen.Pick(monitorChoice);
        popup = new TaskbarUsagePopup(
            rows, readings, readErrors, refresher, reloadData,
            () => { lastPopupClosedTick = Environment.TickCount64; popup = null; },
            palette, fontFamily, scale, Bounds, screen.WorkArea);
        popup.Show();
        TaskbarHost.SetForegroundWindow(popup.Handle);
        popup.Activate();
    }

    void ClosePopup()
    {
        if (popup is null) return;
        var p = popup;
        popup = null;
        if (!p.IsDisposed) p.Close();
    }

    void UpdateHoverTooltip(Point pt)
    {
        var hit = providerRects.FirstOrDefault(t => t.Rect.Contains(pt)).Provider;
        if (hit == hoveredProvider) return;
        hoveredProvider = hit;
        if (hit is not null) tip.SetToolTip(this, tooltipForProvider(hit) + "\n클릭: 상세·새로고침 · 오른쪽 클릭: 메뉴");
        else tip.SetToolTip(this, "클릭: 사용량 상세·새로고침 · 오른쪽 클릭: 메뉴");
    }

    protected override void OnDpiChanged(DpiChangedEventArgs e)
    {
        e.Cancel = true;
        base.OnDpiChanged(e);
        TriggerProbe(resetCache: true);
    }

    static bool IsSystemLightTaskbar()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            return key?.GetValue("SystemUsesLightTheme") is int v && v != 0;
        }
        catch { return false; }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_MOUSEACTIVATE)
        {
            m.Result = (IntPtr)MA_NOACTIVATE;
            return;
        }
        if (m.Msg == TaskbarHost.WM_APP_APPBAR && (int)m.WParam == TaskbarHost.ABN_FULLSCREENAPP)
        {
            appBarFullscreen = m.LParam != IntPtr.Zero;
            // 어느 모니터의 전체 화면인지 교차 확인하기 위해 즉시 프로브를 돌린다.
            TriggerProbe();
            return;
        }
        if (taskbarCreatedMsg != 0 && m.Msg == taskbarCreatedMsg)
        {
            hookedExplorerPid = 0;
            if (appBarRegistered) TaskbarHost.UnregisterAppBarCallback(Handle);
            appBarRegistered = TaskbarHost.RegisterAppBarCallback(Handle);
            appBarFullscreen = false;
            TriggerProbe(resetCache: true);
            return;
        }
        base.WndProc(ref m);
    }

    internal int MeasureLogicalWidth(TaskbarRenderMode mode, int visibleCount)
    {
        if (rows.Count == 0 || visibleCount <= 0) return 0;
        var showCount = Math.Min(visibleCount, rows.Count);
        using var bmp = new Bitmap(1, 1);
        using var g = Graphics.FromImage(bmp);
        var total = 6; // 좌우 외부 패딩 (3 + 3)
        for (var i = 0; i < showCount; i++)
        {
            total += MeasureProviderLogicalWidth(g, rows[i], mode);
            if (i < showCount - 1) total += 9; // 구분선 + 좌우 간격
        }
        if (showCount < rows.Count)
            total += 6 + MeasureText(g, $"+{rows.Count - showCount}", measureRow) + 6;
        return total;
    }

    int MeasureProviderLogicalWidth(Graphics g, UsageRow row, TaskbarRenderMode mode)
    {
        readings.TryGetValue(row.Id, out var reading);
        var labelW = MeasureText(g, row.Label, measureLabel);
        var windows = reading?.Windows ?? [];
        if (windows.Length == 0)
        {
            var statusW = MeasureText(g, TaskbarLayout.EmptyStatusText(reading, readErrors.Contains(row.Id)), measureRow);
            return 8 + labelW + 7 + statusW + 8;
        }
        var maxWinLabelW = 0;
        foreach (var w in windows.Take(2))
            maxWinLabelW = Math.Max(maxWinLabelW, MeasureText(g, TaskbarLayout.ShortWindowLabel(w.Label), measureRow));
        var pctW = MeasureText(g, "100%", measurePct);
        var barW = mode == TaskbarRenderMode.Full ? 5 + LogicalBarWidth : 0;
        return 8 + labelW + 7 + maxWinLabelW + 4 + pctW + barW + 8;
    }

    void Redraw()
    {
        if (preview) { Invalidate(); return; }
        if (!Visible || !lastPlacement.Visible || lastPlacement.Bounds.Width <= 0 || lastPlacement.Bounds.Height <= 0) return;
        PresentLayered(lastPlacement.Bounds);
    }

    static StringFormat CreateTextFormat(bool right) => new(StringFormat.GenericTypographic)
    {
        Alignment = right ? StringAlignment.Far : StringAlignment.Near,
        LineAlignment = StringAlignment.Center,
        Trimming = StringTrimming.EllipsisCharacter,
        FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.MeasureTrailingSpaces
    };

    static int MeasureText(Graphics g, string text, Font font)
    {
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        using var fmt = CreateTextFormat(right: false);
        return (int)Math.Ceiling(g.MeasureString(text, font, int.MaxValue, fmt).Width);
    }

    internal Bitmap RenderSurface(int width, int height, bool? hoverOverride = null, bool? lightTaskbarOverride = null)
    {
        var bmp = new Bitmap(Math.Max(1, width), Math.Max(1, height), PixelFormat.Format32bppPArgb);
        using var g = Graphics.FromImage(bmp);
        g.Clear(Color.Transparent);
        RenderContent(g, bmp.Width, bmp.Height, hoverOverride ?? hovered, lightTaskbarOverride ?? lightTaskbar);
        return bmp;
    }

    void PresentLayered(Rectangle bounds)
    {
        if (preview || IsDisposed || !IsHandleCreated || bounds.Width <= 0 || bounds.Height <= 0) return;
        using var bmp = RenderSurface(bounds.Width, bounds.Height);
        var screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) return;
        var memDc = IntPtr.Zero;
        var hBitmap = IntPtr.Zero;
        var oldBitmap = IntPtr.Zero;
        try
        {
            memDc = CreateCompatibleDC(screenDc);
            if (memDc == IntPtr.Zero) return;
            hBitmap = bmp.GetHbitmap(Color.FromArgb(0));
            oldBitmap = SelectObject(memDc, hBitmap);
            var size = new NativeSize { cx = bounds.Width, cy = bounds.Height };
            var src = new Native.Point { X = 0, Y = 0 };
            var dst = new Native.Point { X = bounds.Left, Y = bounds.Top };
            var blend = new BlendFunction
            {
                BlendOp = AC_SRC_OVER,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = AC_SRC_ALPHA
            };
            UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, ULW_ALPHA);
        }
        finally
        {
            if (oldBitmap != IntPtr.Zero && memDc != IntPtr.Zero) SelectObject(memDc, oldBitmap);
            if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
            if (memDc != IntPtr.Zero) DeleteDC(memDc);
            ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (!preview) return;
        RenderContent(e.Graphics, Width, Height, hovered, lightTaskbar);
    }

    void RenderContent(Graphics g, int width, int height, bool isHovered, bool isLightTaskbar)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        providerRects.Clear();
        textOverflow.Clear();

        var curFg = isLightTaskbar ? LightFgColor : fgColor;
        var curSecondary = isLightTaskbar ? LightSecondaryColor : secondaryColor;
        var curMuted = isLightTaskbar ? LightMutedColor : mutedColor;
        var curProgress = isLightTaskbar ? LightProgressColor : progressColor;
        var curAttention = isLightTaskbar ? LightAttentionColor : attentionColor;
        var curHoverFill = isLightTaskbar ? LightHoverFill : DarkHoverFill;
        var curHoverBorder = isLightTaskbar ? LightHoverBorder : DarkHoverBorder;
        var curDivider = isLightTaskbar ? LightDividerColor : DarkDividerColor;
        var curTrack = isLightTaskbar ? LightTrackColor : DarkTrackColor;

        var pillRect = new Rectangle(0, 0, width - 1, height - 1);
        using (var bgBrush = new SolidBrush(isHovered ? curHoverFill : IdleHitFill))
        using (var bgPath = RoundedPath(pillRect, S(6)))
            g.FillPath(bgBrush, bgPath);
        if (isHovered)
        {
            using var pen = new Pen(curHoverBorder, Math.Max(1, S(1)));
            using var borderPath = RoundedPath(pillRect, S(6));
            g.DrawPath(pen, borderPath);
        }

        if (rows.Count == 0) return;
        var mode = lastPlacement.Mode;
        var showCount = Math.Clamp(lastPlacement.VisibleProviderCount > 0 ? lastPlacement.VisibleProviderCount : rows.Count, 1, rows.Count);
        var now = DateTimeOffset.Now;
        var logicalH = (int)Math.Round(height / scale);
        var x = 3;

        for (var i = 0; i < showCount; i++)
        {
            var row = rows[i];
            var blockW = MeasureProviderLogicalWidth(g, row, mode);
            var blockRect = P(x, 0, blockW, logicalH);
            providerRects.Add((blockRect, row.Id));

            readings.TryGetValue(row.Id, out var reading);
            var hasErr = readErrors.Contains(row.Id);
            var warned = TaskbarLayout.IsProviderWarned(reading, hasErr, now);

            var labelW = MeasureText(g, row.Label, measureLabel);
            DrawLine(g, row.Label, labelFont, measureLabel, warned ? curAttention : curSecondary, new Rectangle(x + 8, 2, labelW + 2, logicalH - 4));

            var dataX = x + 8 + labelW + 7;
            var windows = reading?.Windows ?? [];
            if (windows.Length == 0)
            {
                var statusText = TaskbarLayout.EmptyStatusText(reading, hasErr);
                var statusW = blockW - (dataX - x) - 6;
                DrawLine(g, statusText, rowFont, measureRow, warned ? curAttention : curMuted, new Rectangle(dataX, 2, Math.Max(10, statusW), logicalH - 4));
            }
            else
            {
                var shownWindows = windows.Take(2).ToArray();
                var maxWinLabelW = shownWindows.Max(w => MeasureText(g, TaskbarLayout.ShortWindowLabel(w.Label), measureRow));
                var pctW = MeasureText(g, "100%", measurePct);
                var rowH = shownWindows.Length == 1 ? logicalH - 6 : (logicalH - 6) / 2;
                var startY = 3;

                for (var wi = 0; wi < shownWindows.Length; wi++)
                {
                    var win = shownWindows[wi];
                    var ry = startY + wi * rowH;
                    var rem = TaskbarLayout.RemainingPercent(win.UsedPercent);
                    var winAttn = TaskbarLayout.IsWindowAttention(reading, hasErr, rem, now);
                    var shortLabel = TaskbarLayout.ShortWindowLabel(win.Label);
                    var pctText = TaskbarLayout.FormatPercent(rem);

                    DrawLine(g, shortLabel, rowFont, measureRow, curMuted, new Rectangle(dataX, ry, maxWinLabelW + 2, rowH));
                    DrawLine(g, pctText, pctFont, measurePct, winAttn ? curAttention : curFg, new Rectangle(dataX + maxWinLabelW + 4, ry, pctW + 2, rowH), right: true);

                    if (mode == TaskbarRenderMode.Full)
                    {
                        var barX = dataX + maxWinLabelW + 4 + pctW + 5;
                        var barRect = P(barX, ry + Math.Max(2, (rowH - 4) / 2), LogicalBarWidth, 4);
                        using (var track = new SolidBrush(curTrack)) g.FillRectangle(track, barRect);
                        var fillW = (int)Math.Round(barRect.Width * rem / 100.0);
                        if (fillW > 0)
                        {
                            using var fill = new SolidBrush(winAttn ? curAttention : curProgress);
                            g.FillRectangle(fill, barRect.X, barRect.Y, fillW, barRect.Height);
                        }
                    }
                }
            }

            x += blockW;
            if (i < showCount - 1)
            {
                var divRect = P(x + 4, 8, 1, Math.Max(8, logicalH - 16));
                using var divBrush = new SolidBrush(curDivider);
                g.FillRectangle(divBrush, divRect);
                x += 9;
            }
        }

        if (showCount < rows.Count)
        {
            var more = $"+{rows.Count - showCount}";
            var moreW = MeasureText(g, more, measureRow) + 4;
            DrawLine(g, more, rowFont, measureRow, curMuted, new Rectangle(x + 4, 2, moreW, logicalH - 4));
        }
    }

    Rectangle P(int x, int y, int w, int h) => new(S(x), S(y), S(x + w) - S(x), S(y + h) - S(y));

    void DrawLine(Graphics g, string text, Font font, Font measureFont, Color color, Rectangle logical, bool right = false)
    {
        var rect = P(logical.X, logical.Y, logical.Width, logical.Height);
        using var fmt = CreateTextFormat(right);
        if (preview)
        {
            var drawn = g.MeasureString(text, font, int.MaxValue, fmt);
            if (drawn.Height > rect.Height + 2) textOverflow.Add($"높이 {drawn.Height:0.#}>{rect.Height}: {text}");
            else if (drawn.Width > rect.Width + 1 && MeasureText(g, text, measureFont) <= logical.Width) textOverflow.Add($"폭 {drawn.Width:0.#}>{rect.Width}: {text}");
        }
        using var brush = new SolidBrush(color);
        g.DrawString(text, font, brush, rect, fmt);
    }

    static GraphicsPath RoundedPath(Rectangle rect, int radius)
    {
        var path = new GraphicsPath();
        var d = Math.Max(2, radius * 2);
        path.AddArc(rect.Left, rect.Top, d, d, 180, 90);
        path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
        path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
        path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            ClosePopup();
            refresher.Dispose();
            debounceTimer.Dispose();
            probeWorker?.Dispose();
            if (fgEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(fgEventHook); fgEventHook = IntPtr.Zero; }
            if (objEventHook != IntPtr.Zero) { TaskbarHost.UnhookWinEvent(objEventHook); objEventHook = IntPtr.Zero; }
            if (appBarRegistered && IsHandleCreated) { TaskbarHost.UnregisterAppBarCallback(Handle); appBarRegistered = false; }
            tip.Dispose();
            foreach (var f in new[] { labelFont, rowFont, pctFont, measureLabel, measureRow, measurePct }) f?.Dispose();
        }
        base.Dispose(disposing);
    }
}
