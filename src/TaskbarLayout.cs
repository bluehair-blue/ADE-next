namespace AdeNext;

sealed record TaskbarObstacle(string Source, string ClassName, int Left, int Right);

enum TaskbarRenderMode { Full, Compact }

sealed record TaskbarPlacementRequest(
    Rectangle TaskbarRect,
    bool Enabled,
    bool UserHidden,
    bool FullscreenActive,
    bool TaskbarVisible,
    int ProviderCount,
    string PreferredSide,
    int OffsetPx,
    int MarginPx,
    int BarHeightPx,
    int FullWidthPx,
    IReadOnlyList<int> CompactWidthsByCount,
    IReadOnlyList<TaskbarObstacle> Obstacles,
    bool ExplorerLayoutReliable,
    Rectangle? CurrentBounds = null,
    TaskbarRenderMode? CurrentMode = null,
    int CurrentVisibleCount = 0);

sealed record TaskbarPlacementResult(
    bool Visible,
    Rectangle Bounds,
    TaskbarRenderMode Mode,
    int VisibleProviderCount,
    string? HiddenReason);

static class TaskbarLayout
{
    // 남은 한도 20% 미만은 구독 주간 인계 기준(quotaReserveRatio=0.2)과 맞춘 주의 표시 임계값이다.
    internal const double LowRemainingThreshold = 20.0;

    internal static string ShortWindowLabel(string label)
    {
        var trimmed = label.Trim();
        if (trimmed.Contains("5시간", StringComparison.Ordinal) || trimmed.StartsWith("5h", StringComparison.OrdinalIgnoreCase)) return "5h";
        if (trimmed.Contains("주간", StringComparison.Ordinal) || trimmed.StartsWith("7d", StringComparison.OrdinalIgnoreCase)) return "주";
        return trimmed.Length <= 2 ? trimmed : trimmed[..2];
    }

    internal static double RemainingPercent(double usedPercent)
        => Math.Clamp(100.0 - usedPercent, 0.0, 100.0);

    internal static string FormatPercent(double remaining)
        => remaining is > 0 and < 10 ? $"{remaining:0.#}%" : $"{Math.Round(remaining):0}%";

    internal static bool IsProviderWarned(UsageReading? reading, bool readError, DateTimeOffset now)
        => readError || (reading is not null && (reading.Status is "error" or "needs_login" || Usage.Stale(reading, now)));

    internal static bool IsWindowAttention(UsageReading? reading, bool readError, double remaining, DateTimeOffset now)
        => IsProviderWarned(reading, readError, now) || remaining < LowRemainingThreshold;

    internal static string EmptyStatusText(UsageReading? reading, bool readError)
        => readError ? "파일 오류" : reading?.Status switch { "needs_login" => "로그인 필요", "error" => "조회 실패", _ => "조회 대기" };

    // UIA 컨테이너가 작업 표시줄 전폭의 60% 이상을 덮으면 실제 버튼이 아닌 래퍼 컨테이너로 보고 걸러낸다.
    internal static IReadOnlyList<TaskbarObstacle> FilterReliableObstacles(IReadOnlyList<TaskbarObstacle> raw, Rectangle taskbarRect)
    {
        if (taskbarRect.Width <= 0) return [];
        var maxUiaSpan = (int)(taskbarRect.Width * 0.60);
        var filtered = new List<TaskbarObstacle>(raw.Count);
        foreach (var item in raw)
        {
            var left = Math.Max(taskbarRect.Left, item.Left);
            var right = Math.Min(taskbarRect.Right, item.Right);
            if (right <= left) continue;
            if (item.Source == "uia" && (right - left) >= maxUiaSpan) continue;
            filtered.Add(item with { Left = left, Right = right });
        }
        return filtered;
    }

    internal static TaskbarPlacementResult Solve(TaskbarPlacementRequest req)
    {
        if (!req.Enabled) return Hidden("disabled");
        if (req.UserHidden) return Hidden("user-hidden");
        if (req.ProviderCount <= 0) return Hidden("no-usage");
        if (req.FullscreenActive) return Hidden("fullscreen");
        if (!req.TaskbarVisible || req.TaskbarRect.Width <= 0 || req.TaskbarRect.Height <= 0) return Hidden("taskbar-hidden");
        if (req.TaskbarRect.Width <= req.TaskbarRect.Height) return Hidden("vertical-taskbar");
        if (!req.ExplorerLayoutReliable) return Hidden("probe-unreliable");

        var tb = req.TaskbarRect;
        var margin = Math.Max(0, req.MarginPx);
        var minH = Math.Min(20, tb.Height);
        var height = Math.Clamp(req.BarHeightPx, minH, tb.Height);
        var top = tb.Top + (tb.Height - height) / 2;
        var obstacles = FilterReliableObstacles(req.Obstacles, tb);
        var gaps = ComputeFreeGaps(tb.Left, tb.Right, margin, obstacles);
        if (gaps.Count == 0) return Hidden("no-space");

        var preferRight = string.Equals(req.PreferredSide, "right", StringComparison.OrdinalIgnoreCase);
        var candidates = BuildCandidates(req.ProviderCount, req.FullWidthPx, req.CompactWidthsByCount);

        // 선호 쪽 빈 구간을 먼저 탐색하고, 자리가 없으면 반대쪽 빈 구간으로 자연스럽게 넘긴다.
        foreach (var candidate in candidates)
        {
            var placed = PlaceInGaps(gaps, tb, margin, req.OffsetPx, candidate.Width, preferRight);
            if (placed is not { } idealX) continue;

            // 히스테리시스: 최고 모드(Full, 전체 공급자)에서 현재 자리가 여전히 안전하고 이상 위치와 48px 이내면
            // 앱 아이콘 1~2개 증감에 따른 튐을 막되, 타 위젯이 사라지거나 반대쪽에서 복귀할 수 있으면 즉시 돌아간다.
            if (candidate.Mode == TaskbarRenderMode.Full &&
                req.CurrentBounds is { Width: > 0, Height: > 0 } current &&
                req.CurrentMode == TaskbarRenderMode.Full &&
                req.CurrentVisibleCount == req.ProviderCount &&
                current.Width == candidate.Width &&
                FitsInAnyGap(current.Left, current.Right, gaps) &&
                Math.Abs(current.Left - idealX) <= Math.Max(48, margin * 6))
            {
                return new(true, new Rectangle(current.Left, top, current.Width, height), TaskbarRenderMode.Full, req.ProviderCount, null);
            }

            return new(true, new Rectangle(idealX, top, candidate.Width, height), candidate.Mode, candidate.Count, null);
        }

        return Hidden("no-space");
    }

    static List<(TaskbarRenderMode Mode, int Count, int Width)> BuildCandidates(int providerCount, int fullWidth, IReadOnlyList<int> compactWidths)
    {
        var list = new List<(TaskbarRenderMode, int, int)>();
        if (fullWidth > 0) list.Add((TaskbarRenderMode.Full, providerCount, fullWidth));
        // CompactWidthsByCount[i]는 (i+1)개 공급자를 그릴 때의 컴팩트 폭(남은 공급자가 있으면 +N 배지 포함).
        for (var count = Math.Min(providerCount, compactWidths.Count); count >= 1; count--)
        {
            var width = compactWidths[count - 1];
            if (width > 0) list.Add((TaskbarRenderMode.Compact, count, width));
        }
        return list;
    }

    static int AnchorPoint(Rectangle tb, int margin, int offsetPx, bool preferRight)
        => preferRight ? Math.Max(tb.Left + margin, tb.Right - margin - Math.Max(0, offsetPx))
                       : Math.Min(tb.Right - margin, tb.Left + margin + Math.Max(0, offsetPx));

    static bool FitsInAnyGap(int left, int right, List<(int Start, int End)> gaps)
    {
        foreach (var gap in gaps)
            if (left >= gap.Start && right <= gap.End) return true;
        return false;
    }

    static List<(int Start, int End)> ComputeFreeGaps(int tbLeft, int tbRight, int margin, IReadOnlyList<TaskbarObstacle> obstacles)
    {
        var usableStart = tbLeft + margin;
        var usableEnd = tbRight - margin;
        if (usableEnd <= usableStart) return [];

        var blocked = new List<(int Start, int End)>(obstacles.Count);
        foreach (var item in obstacles)
        {
            var s = Math.Max(usableStart, item.Left - margin);
            var e = Math.Min(usableEnd, item.Right + margin);
            if (e > s) blocked.Add((s, e));
        }
        blocked.Sort((a, b) => a.Start != b.Start ? a.Start.CompareTo(b.Start) : a.End.CompareTo(b.End));

        var merged = new List<(int Start, int End)>();
        foreach (var span in blocked)
        {
            if (merged.Count == 0 || span.Start > merged[^1].End) merged.Add(span);
            else merged[^1] = (merged[^1].Start, Math.Max(merged[^1].End, span.End));
        }

        var gaps = new List<(int Start, int End)>();
        var cursor = usableStart;
        foreach (var span in merged)
        {
            if (span.Start > cursor) gaps.Add((cursor, span.Start));
            cursor = Math.Max(cursor, span.End);
        }
        if (usableEnd > cursor) gaps.Add((cursor, usableEnd));
        return gaps;
    }

    static int? PlaceInGaps(List<(int Start, int End)> gaps, Rectangle tb, int margin, int offsetPx, int width, bool preferRight)
    {
        var anchor = AnchorPoint(tb, margin, offsetPx, preferRight);
        if (!preferRight)
        {
            // 1차: offset 이후부터 왼쪽→오른쪽 순으로 탐색.
            foreach (var gap in gaps)
            {
                var start = Math.Max(gap.Start, anchor);
                if (gap.End - start >= width) return start;
            }
            // 2차: offset이 너무 커서 뒤에 자리가 없으면 전체 빈 구간 중 왼쪽→오른쪽 탐색.
            if (offsetPx > 0)
            {
                foreach (var gap in gaps)
                    if (gap.End - gap.Start >= width) return gap.Start;
            }
            return null;
        }
        else
        {
            for (var i = gaps.Count - 1; i >= 0; i--)
            {
                var gap = gaps[i];
                var end = Math.Min(gap.End, anchor);
                if (end - gap.Start >= width) return end - width;
            }
            if (offsetPx > 0)
            {
                for (var i = gaps.Count - 1; i >= 0; i--)
                {
                    var gap = gaps[i];
                    if (gap.End - gap.Start >= width) return gap.End - width;
                }
            }
            return null;
        }
    }

    internal static Rectangle ClampPopupBounds(Rectangle anchorBar, Size popupSize, Rectangle workArea, int gapPx)
    {
        // 기본은 작업 표시줄 위쪽에 맞추고, 상단 작업 표시줄이면 아래쪽에 띄운다.
        var placeBelow = anchorBar.Bottom <= workArea.Top + 4;
        var y = placeBelow ? anchorBar.Bottom + gapPx : anchorBar.Top - gapPx - popupSize.Height;
        y = Math.Clamp(y, workArea.Top + gapPx, Math.Max(workArea.Top + gapPx, workArea.Bottom - gapPx - popupSize.Height));
        var x = Math.Clamp(anchorBar.Left, workArea.Left + gapPx, Math.Max(workArea.Left + gapPx, workArea.Right - gapPx - popupSize.Width));
        return new Rectangle(x, y, popupSize.Width, popupSize.Height);
    }

    static TaskbarPlacementResult Hidden(string reason) => new(false, Rectangle.Empty, TaskbarRenderMode.Full, 0, reason);
}
