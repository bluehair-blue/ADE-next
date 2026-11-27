using System.Text.Json;

namespace CodexNext;

static class WidgetDesignTest
{
    internal static void Run(string root)
    {
        var directory=Path.Combine(Path.GetTempPath(),"codexnext-widget-design-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);var checks=new List<string>();
        var passed=false;
        try {
        void Assert(bool condition,string name){if(!condition)throw new Exception(name);checks.Add(name);}
        void Write(string name,object value)=>File.WriteAllText(Path.Combine(directory,name),JsonSerializer.Serialize(value,Program.Json));
        var recentAt=DateTimeOffset.Now.AddMinutes(-61).ToString("o");
        // 검사는 이 PC의 설정 대신 고정한 설정을 쓴다: 할 일은 고정 폴더의 priorities.json, 사용량 줄은 주소가 있는 Claude와 주소 없는 로컬 둘.
        UsageRow[] bothRows=[new("claude","Claude","https://claude.ai/settings/usage"),new("local","로컬")];
        WidgetSettings Fixture(string? todo,params UsageRow[] rows)=>new(null,directory,47950,null,null,todo,rows.Length>0?rows:null);
        var todoFile=Path.Combine(directory,"priorities.json");var standard=Fixture(todoFile,bothRows);
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",recentAt,[new("5시간",3),new("주간",7)],"5시간 3% · 주간 7%","claude_cli_usage"));
        var user=Enumerable.Range(1,3).Select(i=>new ActionItem("샘플 프로젝트","긴 제목이 들어가는 경우에도 중요한 다음 할 일을 여유 있게 표시하고 자세한 내용은 툴팁으로 확인합니다","근거 한 문장이 제목 아래에 두 줄까지 표시되어 다음 행동을 바로 정할 수 있습니다.","decision","high","격리된 디자인 검사",root,null,"user-"+i)).ToArray();
        var codex=user.Select((i,index)=>i with{Status="next",Id="codex-"+index}).ToArray();
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture","샘플 디자인 검사",user,codex,[]));
        using var widget=new Widget(root,true,directory,settingsOverride:standard);widget.CreateControl();
        JsonElement Render(Widget target,string name)
        {
            var path=Path.Combine(root,"qa",name+".png");Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            using var bitmap=new Bitmap(target.Width,target.Height);target.DrawToBitmap(bitmap,target.ClientRectangle);bitmap.Save(path);target.SaveLayout(path+".layout.json");
            return JsonDocument.Parse(File.ReadAllText(path+".layout.json")).RootElement.Clone();
        }
        static int Number(JsonElement j,string parent,string key)=>j.GetProperty(parent).GetProperty(key).GetInt32();
        bool FixedRegionsMatch(string baseName,string name,int top,int bottom)
        {
            using var before=new Bitmap(Path.Combine(root,"qa",baseName+".png"));
            using var after=new Bitmap(Path.Combine(root,"qa",name+".png"));
            for(var y=0;y<before.Height;y++){
                if(y>=top&&y<bottom)continue;
                for(var x=0;x<before.Width;x++)if(before.GetPixel(x,y)!=after.GetPixel(x,y))return false;
            }
            return true;
        }
        var full=Render(widget,"native-dark-full");
        Assert(full.GetProperty("userActionIds").GetArrayLength()==3&&full.GetProperty("codexActionIds").GetArrayLength()==3,"All 3+3 priorities present in source data");
        Assert(full.GetProperty("drawnCardCount").GetInt32()==6,"All 3+3 fixture tasks are drawn without folding");
        Assert(full.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일","에이전트가 이어갈 일"]),"Both section headings drawn when agent actions exist");
        Assert(full.GetProperty("taskCardsBottom").GetInt32()<=Number(full,"taskViewport","bottom"),"Task hit regions stay inside viewport");
        Assert(Number(full,"usageBounds","bottom")<=full.GetProperty("height").GetInt32()-28,"Usage section fits with 28px bottom padding");
        var firstLeft=Number(full,"firstCardBounds","left")+10;
        var firstTop=Number(full,"firstCardBounds","top")+10;
        widget.TestHover(new Point(firstLeft,firstTop));Render(widget,"native-dark-hover");
        using(var before=new Bitmap(Path.Combine(root,"qa","native-dark-full.png")))using(var after=new Bitmap(Path.Combine(root,"qa","native-dark-hover.png"))){
            Assert(widget.TestPointerIsHand()&&before.GetPixel(firstLeft,firstTop)!=after.GetPixel(firstLeft,firstTop),"Clickable task changes cursor and rendered surface on hover");
        }
        // Usage observed 61 minutes ago is fresh under the 2-hour stale threshold.
        var localLabels=full.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        var claudeLabels=full.GetProperty("usageLabels").GetProperty("claude").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        var claudeGauges=full.GetProperty("usageGaugeBounds").GetProperty("claude").GetArrayLength();
        Assert(localLabels.Length==1&&localLabels[0].Contains("96% 남음")&&!localLabels[0].Contains("이전 ·"),"61-minute usage renders remaining quota without stale prefix");
        Assert(full.GetProperty("usageLinkBounds").GetArrayLength()==1,"Only the usage row with a link gets a link");
        Assert(claudeLabels.Length==2&&claudeGauges==2&&claudeLabels[0].Contains("97% 남음")&&claudeLabels[1].Contains("93% 남음")&&!claudeLabels.Any(l=>l.Contains("이전 ·")),"Claude renders a separate bar for each window without stale prefix at 61 minutes");
        Assert(full.GetProperty("usageWarned").GetArrayLength()==0,"Fresh usage is drawn without the attention color");
        // Short viewport scroll check (728px height).
        using(var shortWidget=new Widget(root,true,directory,728,settingsOverride:standard)){
            shortWidget.CreateControl();
            var shortBase=Render(shortWidget,"native-dark-short-base");
            Assert(shortBase.GetProperty("taskContentHeight").GetInt32()>Number(shortBase,"taskViewport","bottom")-Number(shortBase,"taskViewport","top"),"Six cards have scroll range on 728px viewport");
            shortWidget.TestWheel(new Point(40,Number(shortBase,"taskViewport","top")+30),-120);var wheeled=Render(shortWidget,"native-dark-wheel");
            Assert(wheeled.GetProperty("taskScroll").GetInt32()>0,"Wheel handler scrolls only the task region");
            Assert(FixedRegionsMatch("native-dark-short-base","native-dark-wheel",Number(wheeled,"taskViewport","top"),Number(wheeled,"taskViewport","bottom")),"Wheel-scrolled text stays within task clipping pixels");
            shortWidget.TestScroll(int.MaxValue);var scrolled=Render(shortWidget,"native-dark-scrolled");
            Assert(scrolled.GetProperty("taskScroll").GetInt32()==scrolled.GetProperty("taskContentHeight").GetInt32()-(Number(scrolled,"taskViewport","bottom")-Number(scrolled,"taskViewport","top")),"Scroll clamps to available content");
            Assert(scrolled.GetProperty("taskCardsBottom").GetInt32()<=Number(scrolled,"taskViewport","bottom"),"Scrolled click targets cannot cover usage section");
            Assert(FixedRegionsMatch("native-dark-short-base","native-dark-scrolled",Number(scrolled,"taskViewport","top"),Number(scrolled,"taskViewport","bottom")),"Fully scrolled text cannot cover fixed header or usage");
        }
        // Empty agent section is hidden.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-no-agent","사용자 할 일만 있음",user,[],[]));
        widget.TestReloadSnapshot();var noAgent=Render(widget,"native-dark-no-agent");
        Assert(noAgent.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일"]),"Agent section heading is hidden when empty");
        // Priority file read error preserves last review time and appends warning.
        File.WriteAllText(Path.Combine(directory,"priorities.json"),"{broken");
        widget.TestReloadSnapshot();var broken=Render(widget,"native-dark-read-error");
        var brokenReview=broken.GetProperty("reviewText").GetString()!;
        Assert(brokenReview.StartsWith("갱신 ")&&brokenReview.Contains("새 내용을 읽지 못함")&&broken.GetProperty("drawnCardCount").GetInt32()==3,"Priority read error keeps the last tasks and shows a warning");
        // Provider with no windows keeps one gauge row and shows no percent.
        Write("usage-local.json",new UsageReading(1,"local","subscription","needs_login",recentAt,[],"로그인 필요","manual"));
        File.Delete(Path.Combine(directory,"usage-claude.json"));
        using var unavailable=new Widget(root,true,directory,settingsOverride:standard);unavailable.CreateControl();
        var unknown=Render(unavailable,"native-dark-unknown");
        var unknownLocal=unknown.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        Assert(unknownLocal.Length==1&&!unknownLocal[0].Contains('%')&&unknown.GetProperty("usageGaugeBounds").GetProperty("local").GetArrayLength()==1,"Provider without windows keeps single-row height and no percentage");
        // Only a provider the user has to act on is drawn in the attention color; a provider never read yet is not.
        var neverRead=unknown.GetProperty("usageLabels").GetProperty("claude").EnumerateArray().Select(x=>x.GetString()!).ToArray();
        Assert(neverRead.SequenceEqual(["조회 대기"])&&unknown.GetProperty("usageWarned").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["local"]),"Login-needed usage is drawn in the attention color and never-read usage is not");
        File.WriteAllText(Path.Combine(directory,"usage-claude.json"),"{broken");
        using var unreadable=new Widget(root,true,directory,settingsOverride:standard);unreadable.CreateControl();
        var failedRead=Render(unreadable,"native-dark-usage-read-error");
        Assert(failedRead.GetProperty("usageWarned").EnumerateArray().Any(x=>x.GetString()=="claude"),"Usage file that cannot be read is drawn in the attention color even before any reading");
        // 배율: 100·125·150·200%에서 사각형의 모서리가 100% 위치 × 배율에서 1px 안에 들고, 글자가 칸을 넘지 않는다.
        // 미리보기 창도 화면보다 높게 만들 수 없어 200%에서 화면에 드는 논리 높이 720으로 그린다.
        Write("priorities.json",new Snapshot(1,DateTimeOffset.Now.ToString("o"),"design-fixture-scale","배율 검사",user,codex,[]));
        Write("usage-claude.json",new UsageReading(1,"claude","subscription","ok",recentAt,[new("5시간",3),new("주간",7)],"5시간 3% · 주간 7%","claude_cli_usage"));
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        static IEnumerable<int> Edges(JsonElement layout)
        {
            yield return layout.GetProperty("width").GetInt32();yield return layout.GetProperty("height").GetInt32();
            foreach(var name in new[]{"firstCardBounds","monitorButtonBounds"})foreach(var edge in new[]{"left","top","right","bottom"})yield return Number(layout,name,edge);
            foreach(var name in new[]{"taskViewport","usageBounds","reviewBounds"})foreach(var edge in new[]{"top","bottom"})yield return Number(layout,name,edge);
            foreach(var name in new[]{"viewportLeft","viewportRight","reviewLeft","reviewRight"})yield return layout.GetProperty(name).GetInt32();
            foreach(var list in new[]{"cardBounds","usageTargetBounds","usageLinkBounds"})
                foreach(var item in layout.GetProperty(list).EnumerateArray())foreach(var edge in new[]{"left","top","right","bottom"})yield return item.GetProperty(edge).GetInt32();
            foreach(var name in new[]{"scrollTrack","scrollThumb"})foreach(var edge in new[]{"left","top","right","bottom"})yield return Number(layout,name,edge);
            foreach(var provider in layout.GetProperty("usageGaugeBounds").EnumerateObject())foreach(var gauge in provider.Value.EnumerateArray())
                foreach(var edge in new[]{"x","y","width","height"})yield return gauge.GetProperty(edge).GetInt32();
        }
        void ScaleCheck(string state,WidgetSettings settings)
        {
            int[]? baseEdges=null;
            foreach(var factor in new[]{1f,1.25f,1.5f,2f}){
                using var scaled=new Widget(root,true,directory,720,factor,settings);scaled.CreateControl();
                var layout=Render(scaled,$"native-dark-scale-{state}-{factor*100:0}");
                var edges=Edges(layout).ToArray();baseEdges??=edges;
                var name=$"{state} {factor*100:0}%";
                Assert(edges.Length==baseEdges.Length,name+" draws the same rectangles as 100%");
                var worst=edges.Zip(baseEdges,(edge,baseEdge)=>Math.Abs(edge-baseEdge*factor)).Max();
                Assert(worst<=1,$"{name} rectangles stay within rounding of 100% × scale (worst {worst:0.##}px)");
                var overflow=layout.GetProperty("textOverflow").EnumerateArray().Select(x=>x.GetString()).ToArray();
                Assert(overflow.Length==0,$"{name} text fits its boxes"+(overflow.Length==0?"":": "+string.Join(" | ",overflow)));
            }
        }
        ScaleCheck("all",standard);
        ScaleCheck("none",Fixture(null));
        ScaleCheck("todo-only",Fixture(todoFile));
        ScaleCheck("usage-only",Fixture(null,bothRows));

        // 할 일 출처. 출처가 없거나 파일이 없으면 할 일 영역이 없고 제목 자리에 이름을 쓰며, 위젯은 내용 높이로 준다.
        JsonElement Show(string name,WidgetSettings settings){using var target=new Widget(root,true,directory,null,1,settings);target.CreateControl();return Render(target,name);}
        void NoTodo(JsonElement layout,string name)
        {
            Assert(!layout.GetProperty("todoShown").GetBoolean()&&layout.GetProperty("titleText").GetString()=="ADE Next"&&layout.GetProperty("drawnSections").GetArrayLength()==0&&
                layout.GetProperty("drawnCardCount").GetInt32()==0&&layout.GetProperty("reviewText").GetString()=="",name+": no task area, the name in the title");
            Assert(layout.GetProperty("height").GetInt32()==layout.GetProperty("fitHeight").GetInt32()&&layout.GetProperty("height").GetInt32()<400,name+": widget shrinks to its content");
        }
        var none=Show("native-dark-source-none",Fixture(null,bothRows));NoTodo(none,"No source");
        Assert(Number(none,"usageBounds","bottom")==none.GetProperty("height").GetInt32()-28&&Number(none,"usageBounds","top")>Number(none,"monitorButtonBounds","bottom"),"No source: usage sits under the title with 28px bottom padding");
        NoTodo(Show("native-dark-source-missing",Fixture(Path.Combine(directory,"없는 파일.json"),bothRows)),"Missing source file");
        var bare=Show("native-dark-source-bare",Fixture(null));NoTodo(bare,"No source and no usage");
        Assert(bare.GetProperty("usageLabels").EnumerateObject().Count()==0&&Number(bare,"usageBounds","bottom")==0,"No usage rows: no usage area");
        // data 밖의 다른 폴더에 둔 파일: 읽히고, 지우면 할 일이 사라진다.
        var elsewhere=Path.Combine(directory,"다른 폴더");Directory.CreateDirectory(elsewhere);var elsewhereFile=Path.Combine(elsewhere,"할 일.json");
        File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),elsewhereFile);
        using(var live=new Widget(root,true,directory,960,1,Fixture(elsewhereFile,bothRows))){
            live.CreateControl();var shown=Render(live,"native-dark-source-example");
            Assert(shown.GetProperty("todoShown").GetBoolean()&&shown.GetProperty("titleText").GetString()=="오늘의 할 일"&&shown.GetProperty("drawnCardCount").GetInt32()==5&&
                shown.GetProperty("drawnSections").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["내가 할 일","에이전트가 이어갈 일"]),"Example file in another folder: all 3+2 tasks drawn");
            Assert(shown.GetProperty("textOverflow").GetArrayLength()==0&&shown.GetProperty("reviewText").GetString()!.StartsWith("갱신 "),"Example file: text fits and the file time is shown");
            live.TestHover(new Point(Number(shown,"firstCardBounds","left")+10,Number(shown,"firstCardBounds","top")+10));
            Assert(!live.TestPointerIsHand(),"Task without projectPath is not offered as a link");
            File.Delete(elsewhereFile);live.TestReloadSnapshot();var gone=Render(live,"native-dark-source-removed");
            NoTodo(gone,"Source file removed");
        }
        File.WriteAllText(elsewhereFile,"{broken");
        var invalid=Show("native-dark-source-invalid",Fixture(elsewhereFile,bothRows));
        Assert(invalid.GetProperty("todoShown").GetBoolean()&&invalid.GetProperty("reviewText").GetString()=="할 일 파일을 읽지 못함"&&invalid.GetProperty("drawnCardCount").GetInt32()==0,"Invalid source file never read: task area says it cannot read the file");
        // 사용량 줄: 설정에 있는 줄만 그린다. 다른 id의 파일은 무시하고, 줄의 id와 provider가 다른 파일은 읽기 오류다.
        Write("usage-other.json",new UsageReading(1,"other","subscription","ok",recentAt,[new("주간",50)],"주간 50% 사용","manual"));
        var one=Show("native-dark-usage-one",Fixture(null,bothRows[0]));
        Assert(one.GetProperty("usageLabels").EnumerateObject().Select(x=>x.Name).SequenceEqual(["claude"]),"One usage row: only that row is drawn, other files are ignored");
        Write("usage-local.json",new UsageReading(1,"other","subscription","ok",recentAt,[new("주간",50)],"주간 50% 사용","manual"));
        var mismatch=Show("native-dark-usage-mismatch",Fixture(null,bothRows));
        Assert(mismatch.GetProperty("usageWarned").EnumerateArray().Any(x=>x.GetString()=="local")&&
            mismatch.GetProperty("usageLabels").GetProperty("local").EnumerateArray().Select(x=>x.GetString()).SequenceEqual(["파일을 읽지 못함"]),"Usage file whose provider is not the row id is a read error and says so");

        // 거꾸로 가는 전이: 없던 파일이 생기고, 깨졌다 고쳐지고, 고친 시각이 같은 채 내용이 바뀐다.
        var later=Path.Combine(elsewhere,"나중.json");
        using(var growing=new Widget(root,true,directory,960,1,Fixture(later,bothRows[0]))){
            growing.CreateControl();var before=Render(growing,"native-dark-source-before");NoTodo(before,"Source not created yet");
            File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),later);growing.TestReloadSnapshot();
            var created=Render(growing,"native-dark-source-created");
            Assert(created.GetProperty("todoShown").GetBoolean()&&created.GetProperty("height").GetInt32()==960&&created.GetProperty("drawnCardCount").GetInt32()==5,"Source created later: task area appears at full height");
            var stamp=File.GetLastWriteTimeUtc(later);
            File.WriteAllText(later,"{\"schemaVersion\":1,\"userActions\":[{\"project\":\"집\",\"action\":\"한 가지만 남음\"}]}");File.SetLastWriteTimeUtc(later,stamp);
            growing.TestReloadSnapshot();var sameTime=Render(growing,"native-dark-source-same-time");
            Assert(sameTime.GetProperty("drawnCardCount").GetInt32()==1,"Content changed under the same file time is read");
            File.WriteAllText(later,"{broken");growing.TestReloadSnapshot();
            Assert(Render(growing,"native-dark-source-broken-again").GetProperty("reviewText").GetString()!.Contains("새 내용을 읽지 못함"),"Broken update keeps the last tasks with a warning");
            File.WriteAllText(later,"{\"schemaVersion\":1,\"reviewedAt\":\"2026-11-27T09:05:00+09:00\",\"userActions\":[]}");growing.TestReloadSnapshot();
            var fixedFile=Render(growing,"native-dark-source-fixed");
            Assert(fixedFile.GetProperty("reviewText").GetString()=="갱신 11-27 09:05"&&fixedFile.GetProperty("drawnCardCount").GetInt32()==0,"Fixed file clears the warning and shows reviewedAt as 11-27 09:05");
        }
        // 할 일 없이 사용량 창이 늘면 내용 높이도 는다.
        Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("주간",4)],"주간 4% 사용","manual"));
        using(var usageGrows=new Widget(root,true,directory,null,1,Fixture(null,bothRows[1]))){
            usageGrows.CreateControl();var small=Render(usageGrows,"native-dark-usage-one-window");
            Write("usage-local.json",new UsageReading(1,"local","subscription","ok",recentAt,[new("5시간",3),new("주간",4)],"5시간 3% · 주간 4%","manual"));usageGrows.TestReloadUsage();
            var tall=Render(usageGrows,"native-dark-usage-two-windows");
            Assert(tall.GetProperty("height").GetInt32()>small.GetProperty("height").GetInt32()&&tall.GetProperty("height").GetInt32()==tall.GetProperty("fitHeight").GetInt32(),"More usage windows grow the fitted height");
        }
        // 설정을 직접 주지 않은 실행: --data-directory의 priorities.json이 설정의 출처보다 먼저이고, 사용량 줄은 설정에서 온다. 설정이 깨지면 알린다.
        var fakeRoot=Path.Combine(directory,"루트");Directory.CreateDirectory(Path.Combine(fakeRoot,"settings"));File.Copy(Path.Combine(root,"theme.json"),Path.Combine(fakeRoot,"theme.json"));
        var fakeSettings=Path.Combine(fakeRoot,"settings","settings.json");var fakeData=Path.Combine(directory,"격리 데이터");Directory.CreateDirectory(fakeData);
        File.Copy(Path.Combine(root,"settings.example","priorities.example.json"),Path.Combine(fakeData,"priorities.json"));
        File.WriteAllText(fakeSettings,"{\"widget\":{\"todo\":{\"source\":\"없는 파일.json\"},\"usage\":[{\"id\":\"claude\",\"label\":\"Claude\"}]}}");
        using(var isolated=new Widget(root:fakeRoot,preview:true,dataDirectory:fakeData)){
            isolated.CreateControl();var layout=Render(isolated,"native-dark-data-directory");
            Assert(layout.GetProperty("todoShown").GetBoolean()&&layout.GetProperty("drawnCardCount").GetInt32()>0&&layout.GetProperty("usageLabels").EnumerateObject().Select(x=>x.Name).SequenceEqual(["claude"]),"--data-directory tasks win over the settings source; usage rows come from settings");
        }
        File.WriteAllText(fakeSettings,"{\"widget\":{\"usage\":[{\"id\":\"Bad\",\"label\":\"x\"}]}}");File.Delete(Path.Combine(fakeData,"priorities.json"));
        using(var misconfigured=new Widget(root:fakeRoot,preview:true,dataDirectory:fakeData)){
            misconfigured.CreateControl();var layout=Render(misconfigured,"native-dark-settings-error");
            Assert(layout.GetProperty("reviewText").GetString()!.StartsWith("설정을 읽지 못함")&&layout.GetProperty("textOverflow").GetArrayLength()==0&&
                layout.GetProperty("height").GetInt32()==layout.GetProperty("fitHeight").GetInt32()&&Number(layout,"reviewBounds","bottom")<=layout.GetProperty("height").GetInt32()-28,"Broken settings.json is announced under the title");
        }
        Directory.CreateDirectory(Path.Combine(root,"qa"));
        passed=true;
        File.WriteAllText(Path.Combine(root,"qa","design-native-test.json"),JsonSerializer.Serialize(new{passed=true,verifiedAt=DateTimeOffset.Now,checks,apiCallsAdded=0,scope="Isolated native Windows Forms rendering and command handlers; no physical desktop input"},Program.Json));
        } catch (Exception ex) {
            throw new Exception($"{ex.Message} (fixture preserved at: {directory})", ex);
        } finally {
            if (passed && Directory.Exists(directory)) Directory.Delete(directory, true);
        }
    }
}
