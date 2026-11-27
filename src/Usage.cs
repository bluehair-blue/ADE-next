using System.Text.Json;

namespace CodexNext;

record UsageWindow(string Label, double UsedPercent, string? ResetAt = null, string? ResetLabel = null);
record UsageReading(int SchemaVersion, string Provider, string Kind, string Status, string ObservedAt,
    UsageWindow[] Windows, string Detail, string Source, string? CheckedAt = null);

static class Usage
{
    // id는 설정의 사용량 줄(widget.usage)이다. 파일 안의 provider가 그 id와 같아야 한다.
    internal static UsageReading Parse(string text, string id)
    {
        var value = JsonSerializer.Deserialize<UsageReading>(text, Program.Json) ?? throw new InvalidDataException();
        if (value.SchemaVersion != 1 || value.Provider != id ||
            value.Kind != "subscription" ||
            value.Status is not ("ok" or "partial" or "needs_login" or "error") ||
            !DateTimeOffset.TryParse(value.ObservedAt, out _) || value.Windows is null || value.Windows.Length > 4 ||
            value.Detail is null || value.Source is null)
            throw new InvalidDataException("Invalid usage reading");
        foreach (var window in value.Windows)
            if (string.IsNullOrWhiteSpace(window.Label) || !double.IsFinite(window.UsedPercent) || window.UsedPercent is < 0 or > 100 ||
                (window.ResetAt is not null && !DateTimeOffset.TryParse(window.ResetAt, out _)))
                throw new InvalidDataException("Invalid usage window");
        if (value.Status == "ok" && value.Windows.Length == 0)
            throw new InvalidDataException("Missing verified usage");
        return value;
    }
    internal static bool Stale(UsageReading value, DateTimeOffset now)
        => now - DateTimeOffset.Parse(value.ObservedAt) > TimeSpan.FromHours(2);
    internal static string Detail(UsageReading? value, DateTimeOffset now)
    {
        if (value is null) return "연결 상태를 확인하고 있습니다";
        var prefix = value.Status switch { "needs_login" => "로그인 필요 · ", "error" => "갱신 실패 · ", _ => Stale(value, now) ? "이전 값 · " : "" };
        return prefix + value.Detail;
    }
    internal static void SelfTest()
    {
        var reading = new UsageReading(1, "claude", "subscription", "ok", DateTimeOffset.Now.ToString("o"),
            [new("주간", 4)], "주간 4% 사용", "claude_cli_usage");
        var text = JsonSerializer.Serialize(reading, Program.Json);
        var parsed = Parse(text, "claude");
        if (parsed.Windows.Length != 1 || parsed.Windows[0].UsedPercent != 4) throw new Exception("Usage round-trip failed");
        if (Stale(reading, DateTimeOffset.Parse(reading.ObservedAt).AddMinutes(61))) throw new Exception("61-minute reading marked stale");
        if (!Stale(reading, DateTimeOffset.Parse(reading.ObservedAt).AddMinutes(121))) throw new Exception("Stale reading failed");
        void Refused(string json, string id, string message) { try { Parse(json, id); } catch (InvalidDataException) { return; } throw new Exception(message); }
        Refused(JsonSerializer.Serialize(reading with { Windows = [new("주간", 101)] }, Program.Json), "claude", "Invalid usage percentage accepted");
        Refused(text, "other", "Usage file for another row accepted");
    }
}
