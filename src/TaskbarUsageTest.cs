using System.Collections;
using System.Text.Json;

namespace AdeNext;

static class TaskbarUsageTest
{
    internal static void Run(string root)
    {
        var temp = Path.Combine(Path.GetTempPath(), "adenext-taskbar-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        var checks = new List<string>();
        var passed = false;
        try
        {
            void Assert(bool cond, string name) { if (!cond) throw new Exception(name); checks.Add(name); }
            var palette = JsonSerializer.Deserialize<Dictionary<string, string>>(File.ReadAllText(Path.Combine(root, "theme.json")))!;

            // 1. widget.taskbar 설정 읽기 및 검증
            var settingsDir = Path.Combine(temp, "settings");
            Directory.CreateDirectory(settingsDir);
            var env = new Hashtable(StringComparer.OrdinalIgnoreCase) { ["ADE_SETTINGS_DIR"] = settingsDir };

            File.WriteAllText(Path.Combine(settingsDir, "settings.json"), "{\"widget\":{\"usage\":[{\"id\":\"claude\",\"label\":\"Claude\"}]}}");
            var def = WidgetSettings.Read(temp, env);
            Assert(def.TaskbarConfig.Enabled && def.TaskbarConfig.Position == "left" && def.TaskbarConfig.Offset == 0,
                "Default widget.taskbar is enabled, left, offset 0");

            File.WriteAllText(Path.Combine(settingsDir, "settings.json"), "{\"widget\":{\"taskbar\":{\"enabled\":false,\"position\":\"right\",\"offset\":24}}}");
            var custom = WidgetSettings.Read(temp, env);
            Assert(!custom.TaskbarConfig.Enabled && custom.TaskbarConfig.Position == "right" && custom.TaskbarConfig.Offset == 24,
                "Valid widget.taskbar options parsed accurately");

            foreach (var bad in new[]
            {
                "{\"widget\":{\"taskbar\":\"left\"}}",
                "{\"widget\":{\"taskbar\":{\"enabled\":\"false\"}}}",
                "{\"widget\":{\"taskbar\":{\"position\":\"center\"}}}",
                "{\"widget\":{\"taskbar\":{\"offset\":-1}}}",
                "{\"widget\":{\"taskbar\":{\"offset\":2001}}}"
            })
            {
                File.WriteAllText(Path.Combine(settingsDir, "settings.json"), bad);
                var rejected = false;
                try { WidgetSettings.Read(temp, env); } catch (InvalidDataException) { rejected = true; }
                Assert(rejected, "Invalid widget.taskbar rejected: " + bad);
            }

            // 2. 라벨/비율/주의 색 규칙
            Assert(TaskbarLayout.ShortWindowLabel("5시간") == "5h" && TaskbarLayout.ShortWindowLabel("주간") == "주" && TaskbarLayout.ShortWindowLabel("월간한도") == "월간",
                "ShortWindowLabel maps 5시간->5h, 주간->주, others->2 chars");
            Assert(TaskbarLayout.FormatPercent(89.0) == "89%" && TaskbarLayout.FormatPercent(9.5) == "9.5%" && TaskbarLayout.FormatPercent(0) == "0%",
                "FormatPercent formats integer >=10 and decimal <10");
            var now = DateTimeOffset.Now;
            var fresh = new UsageReading(1, "claude", "subscription", "ok", now.AddMinutes(-10).ToString("o"), [new("5시간", 11)], "ok", "claude_cli_usage");
            var stale = fresh with { ObservedAt = now.AddHours(-3).ToString("o") };
            var login = fresh with { Status = "needs_login", Windows = [] };
            Assert(!TaskbarLayout.IsWindowAttention(fresh, false, 89, now) &&
                   TaskbarLayout.IsWindowAttention(fresh, false, 19.9, now) &&
                   TaskbarLayout.IsWindowAttention(stale, false, 89, now) &&
                   TaskbarLayout.IsWindowAttention(fresh, true, 89, now) &&
                   TaskbarLayout.IsProviderWarned(login, false, now) &&
                   TaskbarLayout.IsProviderWarned(fresh, true, now),
                "Attention triggers for <20% remaining, stale (>2h), needs_login, and readError=true");

            // 3. 구간 겹침 회피 (SpotifyTaskbarWidget 330x35 + 가운데 정렬 아이콘 + 시스템 트레이)
            var tb = new Rectangle(0, 1392, 2560, 48);
            var centerIcons = new TaskbarObstacle("uia", "AppIcons", 920, 1640);
            var tray = new TaskbarObstacle("win32-tray", "TrayNotifyWnd", 2320, 2560);
            var spotify = new TaskbarObstacle("top-widget", "SpotifyTaskbarWidget", 0, 330);
            var fullContainerNoise = new TaskbarObstacle("uia", "TaskbarFrame", 0, 2560); // 전폭 컨테이너는 필터링돼야 함

            TaskbarPlacementRequest MakeReq(IReadOnlyList<TaskbarObstacle> obs, string side = "left", int offset = 0, bool fullscreen = false, bool tbVis = true, bool reliable = true, Rectangle? cur = null, TaskbarRenderMode? curMode = null, int curCount = 0)
                => new(tb, true, false, fullscreen, tbVis, 2, side, offset, 8, 40, 310, [130, 220], obs, reliable, cur, curMode, curCount);

            var withSpotify = TaskbarLayout.Solve(MakeReq([fullContainerNoise, spotify, centerIcons, tray]));
            Assert(withSpotify.Visible && withSpotify.Mode == TaskbarRenderMode.Full &&
                   withSpotify.Bounds.Left == 338 && withSpotify.Bounds.Right == 648 &&
                   withSpotify.Bounds.Right <= centerIcons.Left - 8,
                "Places right next to SpotifyTaskbarWidget (0..330) at x=338 with 8px gap and ignores full-width UIA container");

            // 상위 Z-밴드(FindWindowEx 전용) 창 합집합·중복 제거 및 DWM 사각형 폴백 회귀 검증
            var mergedHandles = TaskbarHost.MergeWindowHandles(
                [IntPtr.Zero, new IntPtr(0x100D4), new IntPtr(0x50E56)],
                [new IntPtr(0x306AA), new IntPtr(0x50E56), IntPtr.Zero]);
            Assert(mergedHandles.Count == 3 &&
                   mergedHandles[0] == new IntPtr(0x100D4) &&
                   mergedHandles[1] == new IntPtr(0x50E56) &&
                   mergedHandles[2] == new IntPtr(0x306AA),
                "MergeWindowHandles preserves FindWindowEx-only higher-band handles without duplicates");

            var realWin = new Rectangle(12, 1398, 330, 35);
            var trimmedDwm = new Rectangle(12, 1398, 328, 35);
            var staleDwm = new Rectangle(0, 0, 330, 35);
            Assert(TaskbarHost.SelectAccurateRect(trimmedDwm, realWin) == trimmedDwm &&
                   TaskbarHost.SelectAccurateRect(staleDwm, realWin) == realWin &&
                   TaskbarHost.SelectAccurateRect(Rectangle.Empty, realWin) == realWin &&
                   TaskbarHost.SelectAccurateRect(null, realWin) == realWin,
                "SelectAccurateRect prefers intersecting DWM bounds and falls back to GetWindowRect when DWM is stale or empty");

            var liveSpotify = new TaskbarObstacle("top-widget", "HwndWrapper[SpotifyTaskbarWidget]", 12, 342);
            var liveStart = new TaskbarObstacle("uia", "StartButton", 750, 795);
            var liveTray = new TaskbarObstacle("win32-tray", "TrayNotifyWnd", 2238, 2560);
            var liveRes = TaskbarLayout.Solve(new(tb, true, false, false, true, 2, "left", 0, 8, 40, 297, [130, 220], [liveSpotify, liveStart, liveTray], true));
            Assert(liveRes.Visible && liveRes.Bounds.Left == 350 && liveRes.Bounds.Right == 647,
                "Live SpotifyTaskbarWidget span (12..342) places 297px usage bar at 350..647 with 8px gap");

            // 확정된 타사 위젯의 1회 순간 누락 유예 및 2회 연속 누락/창 파괴 시 해제 검증
            var tracker = new ThirdPartyObstacleTracker();
            var spHwnd = new IntPtr(0x306AA);
            var outList = new List<TaskbarObstacle>();
            var needConfirm = tracker.Update([(spHwnd, liveSpotify)], isFirstProbe: true, _ => true, outList);
            Assert(!needConfirm && outList.Count == 1 && outList[0].Left == 12,
                "First probe immediately confirms running third-party widget");
            outList.Clear();
            needConfirm = tracker.Update([], isFirstProbe: false, _ => true, outList);
            Assert(needConfirm && outList.Count == 1 && outList[0].Left == 12,
                "Single transient miss holds confirmed alive third-party widget and requests fast confirm");
            outList.Clear();
            needConfirm = tracker.Update([], isFirstProbe: false, _ => true, outList);
            Assert(!needConfirm && outList.Count == 0,
                "Two consecutive misses release third-party widget obstacle");
            outList.Clear();
            needConfirm = tracker.Update([(spHwnd, liveSpotify)], isFirstProbe: false, _ => true, outList);
            Assert(needConfirm && outList.Count == 0,
                "Newly appearing widget after startup requires 2 consecutive observations");
            outList.Clear();
            needConfirm = tracker.Update([(spHwnd, liveSpotify)], isFirstProbe: false, _ => true, outList);
            Assert(!needConfirm && outList.Count == 1,
                "Second consecutive observation confirms newly appearing widget");
            outList.Clear();
            needConfirm = tracker.Update([], isFirstProbe: false, _ => false, outList);
            Assert(!needConfirm && outList.Count == 0,
                "Destroyed window handle is released immediately without grace delay");

            // 히스테리시스: 가운데 아이콘이 920->870으로 조금 이동해도 현재 자리가 안전하면 움직이지 않음
            var shiftedIcons = new TaskbarObstacle("uia", "AppIcons", 870, 1690);
            var stable = TaskbarLayout.Solve(MakeReq([spotify, shiftedIcons, tray], cur: withSpotify.Bounds, curMode: withSpotify.Mode, curCount: withSpotify.VisibleProviderCount));
            Assert(stable.Visible && stable.Bounds == withSpotify.Bounds,
                "Hysteresis keeps bar stationary when center icons shift without encroaching");

            // 복귀: SpotifyTaskbarWidget이 닫히면 선호 자리(왼쪽 끝 x=8)로 돌아감
            var returnedHome = TaskbarLayout.Solve(MakeReq([centerIcons, tray], cur: withSpotify.Bounds, curMode: withSpotify.Mode, curCount: withSpotify.VisibleProviderCount));
            Assert(returnedHome.Visible && returnedHome.Bounds.Left == 8,
                "Returns to preferred left edge when obstructing widget closes");

            // offset > 0 지정 시 시작 위치가 offset만큼 안쪽으로 밀리고, offset이 너무 크면 앞쪽 빈 구간으로 2차 폴백
            var withOffset = TaskbarLayout.Solve(MakeReq([centerIcons, tray], side: "left", offset: 60));
            Assert(withOffset.Visible && withOffset.Bounds.Left == 68,
                "Positive offset shifts left-aligned placement inward");
            var hugeOffset = TaskbarLayout.Solve(MakeReq([centerIcons, tray], side: "left", offset: 1800));
            Assert(hugeOffset.Visible && hugeOffset.Bounds.Left >= centerIcons.Right + 8,
                "Large offset falls back cleanly to available open span");

            // 얇은 작업 표시줄(<20px)에서도 ArgumentException 없이 안전하게 처리
            var thinTb = new Rectangle(0, 1424, 2560, 16);
            var thinRes = TaskbarLayout.Solve(new(thinTb, true, false, false, true, 2, "left", 0, 8, 40, 310, [130, 220], [centerIcons, tray], true));
            Assert(thinRes.Visible && thinRes.Bounds.Height == 16,
                "Sub-20px taskbar height clamps without throwing");

            // 다른 위젯이 현재 자리를 침범하면 즉시 새 빈 구간으로 이동
            var biggerSpotify = new TaskbarObstacle("top-widget", "SpotifyTaskbarWidget", 0, 500);
            var moved = TaskbarLayout.Solve(MakeReq([biggerSpotify, centerIcons, tray], cur: withSpotify.Bounds, curMode: withSpotify.Mode, curCount: withSpotify.VisibleProviderCount));
            Assert(moved.Visible && moved.Bounds.Left == 508 && moved.Bounds.Right == 818,
                "Relocates immediately when another taskbar widget expands into current bounds");

            // 왼쪽 빈 공간이 좁아 Full(310)이 안 들어가면 Compact(220)로 축소(단, 오른쪽에 더 큰 빈 공간이 있으면 오른쪽으로 이동할 수도 있으니 왼쪽·오른쪽 둘 다 제한해 검증)
            var packedLeft = new TaskbarObstacle("top-widget", "Music", 0, 620); // gap 628..912 = 284px (< 310, >= 220)
            var packedRight = new TaskbarObstacle("top-widget", "ClockExt", 1640, 2320); // 오른쪽 빈 공간 없음
            var compact = TaskbarLayout.Solve(MakeReq([packedLeft, centerIcons, packedRight, tray]));
            Assert(compact.Visible && compact.Mode == TaskbarRenderMode.Compact && compact.VisibleProviderCount == 2 &&
                   compact.Bounds.Left >= packedLeft.Right + 8 && compact.Bounds.Right <= centerIcons.Left - 8,
                "Falls back to compact mode without overlapping when full width does not fit");

            // 왼쪽이 아예 막히면(예: 왼쪽 정렬 아이콘) 오른쪽 빈 공간으로 자동 이동
            var leftAlignedIcons = new TaskbarObstacle("uia", "LeftIcons", 0, 1200);
            var fallbackRight = TaskbarLayout.Solve(MakeReq([leftAlignedIcons, tray], side: "left"));
            Assert(fallbackRight.Visible && fallbackRight.Mode == TaskbarRenderMode.Full &&
                   fallbackRight.Bounds.Left >= leftAlignedIcons.Right + 8 && fallbackRight.Bounds.Right <= tray.Left - 8,
                "Moves to opposite open span when preferred side has no room");

            // 오른쪽 선호 시 트레이 왼쪽에 정렬 + 타 위젯 회피
            var rightWidget = new TaskbarObstacle("top-widget", "NetSpeed", 2100, 2300);
            var rightPref = TaskbarLayout.Solve(MakeReq([centerIcons, rightWidget, tray], side: "right"));
            Assert(rightPref.Visible && rightPref.Bounds.Right == 2092 && rightPref.Bounds.Left == 1782,
                "Right-preferred placement sits left of right-side widget with 8px gap");

            // 공간이 전혀 없으면 겹치지 않고 숨김
            var wall = new TaskbarObstacle("top-widget", "Wall", 0, 2500);
            var noSpace = TaskbarLayout.Solve(MakeReq([wall]));
            Assert(!noSpace.Visible && noSpace.HiddenReason == "no-space",
                "Hides cleanly with no-space instead of overlapping");

            // 전체 화면 / 자동 숨김 / 프로브 실패 시 숨김과 사유 확인
            var fs = TaskbarLayout.Solve(MakeReq([centerIcons, tray], fullscreen: true));
            var ah = TaskbarLayout.Solve(MakeReq([centerIcons, tray], tbVis: false));
            var ur = TaskbarLayout.Solve(MakeReq([centerIcons, tray], reliable: false));
            Assert(!fs.Visible && fs.HiddenReason == "fullscreen", "Hides during fullscreen with reason");
            Assert(!ah.Visible && ah.HiddenReason == "taskbar-hidden", "Hides when taskbar is auto-hidden with reason");
            Assert(!ur.Visible && ur.HiddenReason == "probe-unreliable", "Hides when explorer UIA probe is unreliable with reason");

            // UsageRefresher.FindScript 검증
            using var refresher = new UsageRefresher(root, temp);
            Assert(refresher.FindScript("claude")?.EndsWith("Refresh-ClaudeUsage.ps1", StringComparison.OrdinalIgnoreCase) == true &&
                   refresher.FindScript("agy")?.EndsWith("Refresh-AgyUsage.ps1", StringComparison.OrdinalIgnoreCase) == true &&
                   refresher.FindScript("unknown-provider") is null &&
                   refresher.FindScript("../bad") is null,
                "UsageRefresher.FindScript resolves known root scripts and rejects unknown/invalid IDs");

            // 4. 팝업 위치 클램핑 (하단/상단 작업 표시줄, 좌우 가장자리)
            var work = new Rectangle(0, 0, 2560, 1392);
            var popupBottom = TaskbarLayout.ClampPopupBounds(new Rectangle(338, 1396, 310, 40), new Size(340, 260), work, 8);
            Assert(popupBottom.Bottom <= work.Bottom && popupBottom.Left >= work.Left && popupBottom.Right <= work.Right,
                "Popup stays inside work area above bottom taskbar");
            var popupEdge = TaskbarLayout.ClampPopupBounds(new Rectangle(2400, 1396, 150, 40), new Size(340, 260), work, 8);
            Assert(popupEdge.Right == work.Right - 8, "Popup clamps against right screen edge");
            var topWork = new Rectangle(0, 48, 1920, 1032);
            var popupTop = TaskbarLayout.ClampPopupBounds(new Rectangle(100, 4, 310, 40), new Size(340, 260), topWork, 8);
            Assert(popupTop.Top >= topWork.Top && popupTop.Bottom <= topWork.Bottom, "Popup opens below top taskbar inside work area");

            // 5. 100% ~ 200% DPI 오프스크린 렌더 + textOverflow 0 검증
            UsageRow[] rows = [new("claude", "Claude", "https://claude.ai/settings/usage"), new("agy", "AGY")];
            var readings = new Dictionary<string, UsageReading>
            {
                ["claude"] = new(1, "claude", "subscription", "ok", now.AddMinutes(-5).ToString("o"), [new("5시간", 11), new("주간", 2)], "5시간 11% · 주간 2%", "claude_cli_usage"),
                ["agy"] = new(1, "agy", "subscription", "ok", now.AddMinutes(-5).ToString("o"), [new("5시간", 18), new("주간", 13)], "5시간 18% · 주간 13%", "agy_cli_usage")
            };
            var emptyErrors = new HashSet<string>();
            using var dummyMenu = new ContextMenuStrip();
            foreach (var mode in new[] { TaskbarRenderMode.Full, TaskbarRenderMode.Compact })
            {
                foreach (var scale in new[] { 1f, 1.25f, 1.5f, 2f })
                {
                    using var bar = new TaskbarUsageBar(
                        root, temp, rows, readings, emptyErrors, new(), null, palette, WidgetSettings.Family(null),
                        dummyMenu, _ => "", () => { }, () => { },
                        preview: true, previewScale: scale, previewMode: mode, previewVisibleProviders: 2);
                    bar.CreateControl();
                    using var bmp = bar.RenderSurface(bar.Width, bar.Height, hoverOverride: false);
                    if (scale == 1f)
                    {
                        var outPath = Path.Combine(root, "qa", $"taskbar-{mode.ToString().ToLowerInvariant()}-100.png");
                        Directory.CreateDirectory(Path.GetDirectoryName(outPath)!);
                        bmp.Save(outPath);
                    }
                    // 투명 배경(코너 alpha=0, 내부 빈 배경 alpha=1 히트 영역)과 실제 그려진 텍스트/막대(alpha>=200) 확인
                    var cornerAlpha = bmp.GetPixel(0, 0).A;
                    var idleBgAlpha = bmp.GetPixel(Math.Min(4, bmp.Width - 1), bmp.Height / 2).A;
                    var maxAlpha = 0;
                    for (var py = 0; py < bmp.Height; py += 2)
                        for (var px = 0; px < bmp.Width; px += 2)
                            maxAlpha = Math.Max(maxAlpha, bmp.GetPixel(px, py).A);
                    Assert(cornerAlpha == 0 && idleBgAlpha == 1 && maxAlpha >= 200,
                        $"Taskbar {mode} {scale * 100:0}% renders transparent hit-test background (corner={cornerAlpha}, bg={idleBgAlpha}) with opaque foreground (max={maxAlpha})");
                    if (scale == 1f && mode == TaskbarRenderMode.Full)
                    {
                        using var hoverBmp = bar.RenderSurface(bar.Width, bar.Height, hoverOverride: true);
                        var hoverBgAlpha = hoverBmp.GetPixel(Math.Min(4, hoverBmp.Width - 1), hoverBmp.Height / 2).A;
                        Assert(hoverBgAlpha is >= 15 and <= 45,
                            $"Taskbar hover state renders subtle translucent pill (alpha={hoverBgAlpha})");

                        using var lightBmp = bar.RenderSurface(bar.Width, bar.Height, hoverOverride: false, lightTaskbarOverride: true);
                        var minLightTextLuma = 255;
                        for (var py = 0; py < lightBmp.Height; py++)
                            for (var px = 0; px < lightBmp.Width; px++)
                            {
                                var c = lightBmp.GetPixel(px, py);
                                if (c.A >= 200) minLightTextLuma = Math.Min(minLightTextLuma, (c.R + c.G + c.B) / 3);
                            }
                        Assert(minLightTextLuma < 100,
                            $"Light taskbar mode uses dark ink for legibility (minLuma={minLightTextLuma})");
                    }
                    Assert(bar.PreviewTextOverflow.Count == 0,
                        $"Taskbar {mode} {scale * 100:0}% renders with zero text overflow" +
                        (bar.PreviewTextOverflow.Count == 0 ? "" : ": " + string.Join(" | ", bar.PreviewTextOverflow)));
                }
            }

            // 팝업 오프스크린 렌더 검증
            using (var popup = new TaskbarUsagePopup(rows, readings, emptyErrors, new UsageRefresher(root, temp), () => { }, () => { },
                palette, WidgetSettings.Family(null), 1f, new Rectangle(338, 1396, 310, 40), work, preview: true))
            {
                popup.CreateControl();
                using var bmp = new Bitmap(popup.Width, popup.Height);
                popup.DrawToBitmap(bmp, popup.ClientRectangle);
                var outPath = Path.Combine(root, "qa", "taskbar-popup-100.png");
                bmp.Save(outPath);
                Assert(popup.Width == 340 && popup.Height > 180, "Taskbar popup renders at expected dimensions");
            }

            Directory.CreateDirectory(Path.Combine(root, "qa"));
            passed = true;
            File.WriteAllText(Path.Combine(root, "qa", "taskbar-test.json"), JsonSerializer.Serialize(new
            {
                passed = true,
                verifiedAt = DateTimeOffset.Now,
                checks
            }, Program.Json));
        }
        catch (Exception ex)
        {
            throw new Exception($"{ex.Message} (fixture: {temp})", ex);
        }
        finally
        {
            if (passed && Directory.Exists(temp)) Directory.Delete(temp, true);
        }
    }
}
