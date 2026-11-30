using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace KeikoDesktop;

/// <summary>只调用当前应用随附的 Node/CLI；带代理或 Token 的正文只在私有管道及内存中流转。</summary>
internal sealed class Package
{
    internal string Root => Path.Combine(AppContext.BaseDirectory, "resources");
    internal string Node => Path.Combine(Root, "service", "runtime", "node.exe");
    internal string Cli => Path.Combine(Root, "service", "app", "dist", "cli.js");

    internal ProcessStartInfo Command(string executable, IEnumerable<string> args)
    {
        var info = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false, true), StandardErrorEncoding = Encoding.UTF8,
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) };
        foreach (var argument in args) info.ArgumentList.Add(argument);
        foreach (var key in info.Environment.Keys.ToArray())
        {
            var upper = key.ToUpperInvariant();
            if (upper is "NODE_OPTIONS" or "NODE_PATH" or "NODE_REPL_EXTERNAL_MODULE" or "ELECTRON_RUN_AS_NODE" ||
                upper.StartsWith("DYLD_") || upper.StartsWith("LD_")) info.Environment.Remove(key);
        }
        return info;
    }

    internal async Task<JsonElement> Helper(IEnumerable<string> args)
    {
        if (!File.Exists(Path.Combine(Root, "keiko-desktop.json"))) throw new InvalidOperationException("应用发行描述缺失，请重新安装完整应用。");
        using var process = Process.Start(Command(Node, new[] { Cli }.Concat(args))) ?? throw new InvalidOperationException("无法执行随附启动准备。");
        process.StandardInput.Close();
        var output = process.StandardOutput.ReadToEndAsync();
        var errors = process.StandardError.ReadToEndAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(60));
        try { await process.WaitForExitAsync(deadline.Token); }
        catch { process.Kill(true); await process.WaitForExitAsync(); throw new InvalidOperationException("启动准备超时或中断。"); }
        var text = await output; var diagnostics = await errors;
        if (process.ExitCode != 0 || text.Length > 2_097_152)
        {
            string? detail = null;
            try { using var failure = JsonDocument.Parse(diagnostics); detail = failure.RootElement.GetProperty("error").Text("message"); } catch { }
            throw new InvalidOperationException(detail ?? "启动准备失败，请检查 desktop.json 权限、随附资源及已有实例。");
        }
        using var document = JsonDocument.Parse(text); return document.RootElement.Clone();
    }

    internal Task<JsonElement> Context(string? root, int? host = null, int? guardian = null)
    {
        var args = new List<string> { "__desktop-context", "--json" };
        if (root != null) args.AddRange(["--data-root", root]);
        if (host != null && guardian != null) args.AddRange(["--host-pid", host.ToString()!, "--guardian-pid", guardian.ToString()!]);
        return Helper(args);
    }

    /// <summary>有界 JSON 行协议；不将原始帧或解析失败的敏感正文写入异常诊断。</summary>
    internal static async IAsyncEnumerable<JsonElement> Frames(StreamReader reader, [EnumeratorCancellation] CancellationToken cancellation = default)
    {
        var buffer = new char[4096]; var line = new StringBuilder();
        for (;;)
        {
            var count = await reader.ReadAsync(buffer.AsMemory(), cancellation);
            if (count == 0) yield break;
            for (var index = 0; index < count; index++)
            {
                if (buffer[index] == '\n')
                {
                    JsonElement value;
                    try { using var document = JsonDocument.Parse(line.ToString()); value = document.RootElement.Clone(); }
                    catch { throw new InvalidOperationException("桌面私有协议格式无效。"); }
                    line.Clear(); yield return value;
                }
                else { line.Append(buffer[index]); if (line.Length > 65_536) throw new InvalidOperationException("桌面私有帧超过大小上限。"); }
            }
        }
    }
}

internal static class Json
{
    internal static string Text(this JsonElement value, string key) => value.GetProperty(key).GetString() ?? throw new InvalidOperationException("桌面协议字段缺失。");
    internal static bool Has(this JsonElement value, string key) => value.TryGetProperty(key, out var item) && item.ValueKind != JsonValueKind.Null;
}
