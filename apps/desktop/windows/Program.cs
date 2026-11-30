using System.Diagnostics;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;

namespace KeikoDesktop;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        using var installationMarker = new Mutex(false, @"Local\KeikoDesktopRunning");
        Console.OutputEncoding = new UTF8Encoding(false);
        string? Value(string option) { var index = Array.IndexOf(args, option); return index >= 0 && index + 1 < args.Length ? args[index + 1] : null; }
        if (args.Contains("--guardian"))
        {
            if (!int.TryParse(Value("--host-pid"), out var host) || Value("--data-root") is not string root || Value("--context-sha256") is not string hash) return 1;
            return Guardian.Run(host, root, hash).GetAwaiter().GetResult();
        }
        ApplicationConfiguration.Initialize();
        using var context = new DesktopApplication(Value("--data-root"));
        Application.Run(context);
        return 0;
    }
}

/// <summary>托盘宿主不创建业务窗口；只管理自己的 guardian，连接外部实例时不取得服务所有权。</summary>
internal sealed class DesktopApplication : ApplicationContext
{
    private Icon trayIcon = LoadTrayIcon();
    private readonly NotifyIcon icon = new() { Visible = true, Text = "Keiko" };
    private readonly ContextMenuStrip menu = new();
    private readonly Control dispatcher = new();
    private readonly Package package = new();
    private readonly string? requestedRoot;
    private JsonElement context;
    private JsonElement consoleGateway, consoleProcess;
    private bool openingConsole;
    private Process? guardian;
    private NamedPipeServerStream? broker;
    private string? address;
    private bool owned, treeExited = true, quitting, failed;
    private bool updating;
    private bool preparing;
    private int pendingHelpers;
    private string? activeLaunchId;
    private readonly HashSet<string> credentialRequests = [];
    private readonly SemaphoreSlim writes = new(1, 1);

    internal DesktopApplication(string? root)
    {
        requestedRoot = root;
        dispatcher.CreateControl(); icon.Icon = trayIcon; icon.ContextMenuStrip = menu;
        icon.DoubleClick += (_, _) => OpenConsole();
        SystemEvents.SessionEnding += SessionEnding;
        SystemEvents.UserPreferenceChanged += UserPreferenceChanged;
        Rebuild("正在准备…"); _ = Prepare();
    }
    /// <summary>按任务栏主题选择黑白托盘图，返回由宿主持有并释放的独立图标；缺少内嵌资源时拒绝启动。</summary>
    private static Icon LoadTrayIcon()
    {
        var lightTheme = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
            "SystemUsesLightTheme", 0) is int value && value == 1;
        var name = lightTheme ? "KeikoDesktop.TrayIcon.ico" : "KeikoDesktop.TrayIconLight.ico";
        using var stream = typeof(DesktopApplication).Assembly.GetManifestResourceStream(name)
            ?? throw new InvalidOperationException("应用缺少托盘图标资源。");
        using var image = new Icon(stream, SystemInformation.SmallIconSize);
        return (Icon)image.Clone();
    }
    /// <summary>系统偏好变化后在 UI 线程替换托盘图，及时释放旧实例以免长期驻留积累 GDI 句柄。</summary>
    private void UserPreferenceChanged(object sender, UserPreferenceChangedEventArgs args) => UI(() =>
    {
        var next = LoadTrayIcon();
        icon.Icon = next; trayIcon.Dispose(); trayIcon = next;
    });
    private void UI(Action action)
    {
        if (dispatcher.IsDisposed) return;
        if (dispatcher.InvokeRequired) dispatcher.BeginInvoke(action); else action();
    }
    private void Alert(string text) => MessageBox.Show(text, "Keiko", MessageBoxButtons.OK, MessageBoxIcon.Information);
    private void Rebuild(string state)
    {
        menu.Items.Clear(); menu.Items.Add(new ToolStripMenuItem(state) { Enabled = false });
        if (context.ValueKind == JsonValueKind.Object) menu.Items.Add(new ToolStripMenuItem(context.Text("dataRoot")) { Enabled = false });
        menu.Items.Add("打开控制台", null, (_, _) => OpenConsole()).Enabled = address != null && !quitting;
        menu.Items.Add("复制连接凭据", null, (_, _) => { _ = CopyCredential(); }).Enabled = address != null && !quitting;
        menu.Items.Add("打开诊断目录", null, (_, _) =>
        {
            if (context.ValueKind == JsonValueKind.Object) Open(Path.Combine(context.Text("dataRoot"), "logs"));
        });
        menu.Items.Add("重试启动", null, (_, _) => { if (treeExited && failed && !quitting) { failed = false; _ = Prepare(); } }).Enabled = treeExited && failed && !quitting;
        menu.Items.Add("退出 Keiko", null, (_, _) => ExitThread());
    }
    private async Task Prepare()
    {
        if (preparing || quitting) return;
        preparing = true; pendingHelpers++;
        try
        {
            var prepared = await package.Context(requestedRoot);
            UI(() =>
            {
                if (quitting) return;
                if (context.ValueKind == JsonValueKind.Object && context.Text("contextSha256") != prepared.Text("contextSha256"))
                { failed = true; Rebuild("配置已变化，须重新打开"); Alert("启动配置或 GUI 环境已变化，请退出并重新打开应用。"); return; }
                context = prepared; _ = Begin();
            });
        }
        catch (Exception error) { UI(() => { if (!quitting) { failed = true; Rebuild("启动失败"); Alert(error.Message); } }); }
        finally { UI(() => { preparing = false; pendingHelpers--; TryFinishExit(); }); }
    }
    private async Task<bool> AcquireBroker()
    {
        if (broker != null) return true;
        var sid = WindowsIdentity.GetCurrent().User!.Value.Replace('-', '_');
        var name = "keiko-desktop-" + sid + "-" + context.Text("leaseName");
        try { broker = new NamedPipeServerStream(name, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly); }
        catch (IOException)
        {
            try
            {
                using var client = new NamedPipeClientStream(".", name, PipeDirection.Out, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await client.ConnectAsync(timeout.Token);
                await client.WriteAsync("open\n"u8.ToArray(), timeout.Token); await client.FlushAsync(timeout.Token);
                UI(() => base.ExitThreadCore()); return false;
            }
            catch { throw new InvalidOperationException("已有桌面宿主身份或状态无法确认，请稍后重试。"); }
        }
        _ = Task.Run(async () =>
        {
            while (broker != null)
            {
                try
                {
                    await broker.WaitForConnectionAsync();
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                    var buffer = new byte[16]; var count = await broker.ReadAsync(buffer, timeout.Token);
                    if (Encoding.UTF8.GetString(buffer, 0, count).Trim() == "open") UI(OpenConsole);
                    broker.Disconnect();
                }
                catch (OperationCanceledException) { if (broker?.IsConnected == true) broker.Disconnect(); }
                catch { return; }
            }
        });
        return true;
    }
    private async Task Begin()
    {
        try
        {
            if (!await AcquireBroker() || quitting || dispatcher.IsDisposed) return;
            if (context.Has("existing"))
            {
                if (MessageBox.Show("连接已有服务，退出应用不会停止该服务。\n数据根：" + context.Text("dataRoot"), "Keiko", MessageBoxButtons.OKCancel) != DialogResult.OK)
                { base.ExitThreadCore(); return; }
                owned = false; address = context.GetProperty("existing").Text("url");
                consoleGateway = context.GetProperty("existing").GetProperty("gateway"); consoleProcess = context.GetProperty("existing").GetProperty("process");
                Rebuild("连接已有服务"); OpenConsole(); return;
            }
            var command = package.Command(Environment.ProcessPath!, ["--guardian", "--host-pid", Environment.ProcessId.ToString(), "--data-root", context.Text("dataRoot"), "--context-sha256", context.Text("contextSha256")]);
            var process = Process.Start(command) ?? throw new InvalidOperationException();
            guardian = process; owned = true; treeExited = false; address = null; Rebuild("正在启动 Gateway…");
            _ = process.StandardError.ReadToEndAsync();
            _ = Task.Run(async () =>
            {
                try { await foreach (var item in Package.Frames(process.StandardOutput)) UI(() =>
                {
                    try { Receive(item); }
                    catch { failed = true; address = null; quitting = false; Rebuild("控制消息无效"); Alert("guardian 控制消息无效，已保留实例保护状态。"); }
                }); }
                catch { UI(() => { failed = true; address = null; Rebuild("控制通道异常"); Alert("控制通道损坏，所属进程树尚未确认退出。"); }); }
                await process.WaitForExitAsync(); await Task.Delay(200);
                UI(() =>
                {
                    if (guardian != process || treeExited) return;
                    failed = true; address = null; quitting = false; Rebuild("guardian 异常退出");
                    Alert("guardian 已异常退出，Job 回收属于最后兜底。尚未确认原实例收口，请检查诊断后重新打开应用。");
                });
            });
        }
        catch { failed = true; treeExited = true; Rebuild("启动失败"); Alert("桌面启动失败，未接管已有服务。请检查应用资源、私有配置及本地实例。"); }
    }
    private void Receive(JsonElement item)
    {
        switch (item.Text("type"))
        {
            case "ready":
                if (quitting) { _ = Send("stop"); return; }
                activeLaunchId = item.Text("launchId");
                consoleGateway = item.GetProperty("gateway"); consoleProcess = item.GetProperty("process");
                address = item.Text("url"); failed = false; Rebuild("正在运行"); OpenConsole(); break;
            case "update-exit":
                if (owned && !treeExited && item.Text("launchId") == activeLaunchId && Guid.TryParse(item.Text("operationId"), out _))
                { updating = true; ExitThread(); }
                break;
            case "credential":
                if (credentialRequests.Remove(item.Text("requestId")) && !quitting) Clipboard.SetText(item.Text("token"));
                break;
            case "failure":
                if (item.Text("stage") != "credential") { failed = true; address = null; quitting = false; Rebuild("运行或停机失败"); }
                Alert(item.Text("message")); break;
            case "lease-busy":
                treeExited = true; Alert("同目录实例仍在运行或回收中。请等待原实例确认退出后再打开应用。"); base.ExitThreadCore(); break;
            case "tree-exited":
                treeExited = true; address = null;
                if (!item.GetProperty("graceful").GetBoolean()) Alert("Gateway 已回收，但本次不是正常停机；请检查退出诊断和未完成任务。");
                if (quitting) TryFinishExit(); else { failed = true; Rebuild("Gateway 已退出，可重试启动"); }
                break;
        }
    }
    private void OpenConsole() { _ = OpenConsoleConnection(); }
    /// <summary>向原实例取得单次浏览器授权；核对启动身份，退出或实例变化后不消费迟到结果。</summary>
    private async Task OpenConsoleConnection()
    {
        if (quitting || openingConsole || address == null || consoleGateway.ValueKind != JsonValueKind.Object || consoleProcess.ValueKind != JsonValueKind.Object) return;
        var expectedAddress = address; var expectedLaunchId = activeLaunchId;
        var expected = consoleGateway; var fingerprint = consoleProcess.Text("fingerprint");
        openingConsole = true; pendingHelpers++;
        try
        {
            var result = await package.Helper(["__desktop-console", "--data-root", context.Text("dataRoot"), "--json"]);
            var browserAddress = new Uri(result.Text("url"));
            var baseAddress = new UriBuilder(browserAddress) { Fragment = "" }.Uri;
            if (result.Text("instanceId") != expected.Text("instanceId") || result.GetProperty("pid").GetInt32() != expected.GetProperty("pid").GetInt32() ||
                result.Text("startedAt") != expected.Text("startedAt") || result.Text("processFingerprint") != fingerprint ||
                baseAddress.AbsoluteUri != new Uri(expectedAddress).AbsoluteUri ||
                !System.Text.RegularExpressions.Regex.IsMatch(browserAddress.Fragment, "^#keiko_pair=[A-Za-z0-9_-]{43}$")) throw new InvalidOperationException();
            UI(() => { if (!quitting && address == expectedAddress && activeLaunchId == expectedLaunchId) Open(browserAddress.AbsoluteUri); });
        }
        catch
        {
            UI(() =>
            {
                if (quitting || address != expectedAddress || activeLaunchId != expectedLaunchId) return;
                Open(expectedAddress);
                Alert("自动连接暂不可用，已打开控制台；可重试或使用“复制连接凭据”手动连接。");
            });
        }
        finally { UI(() => { openingConsole = false; pendingHelpers--; TryFinishExit(); }); }
    }
    private void Open(string path)
    {
        try { Process.Start(new ProcessStartInfo(path) { UseShellExecute = true }); }
        catch { Alert("无法打开默认浏览器或诊断目录。"); }
    }
    /// <summary>核对原连接的持久 ID、PID、启动时间及进程指纹后复制凭据，拒绝同实例的其他启动。</summary>
    private async Task CopyCredential()
    {
        if (quitting) return;
        if (owned) { var id = Guid.NewGuid().ToString(); credentialRequests.Add(id); await Send("credential", id); return; }
        pendingHelpers++;
        try
        {
            var existing = context.GetProperty("existing");
            var expected = existing.GetProperty("gateway");
            var fingerprint = existing.GetProperty("process").Text("fingerprint");
            var result = await package.Helper(["__desktop-external-credential", "--data-root", context.Text("dataRoot"), "--json"]);
            if (result.Text("instanceId") != expected.Text("instanceId") || result.GetProperty("pid").GetInt32() != expected.GetProperty("pid").GetInt32() ||
                result.Text("startedAt") != expected.Text("startedAt") || result.Text("processFingerprint") != fingerprint) throw new InvalidOperationException();
            UI(() => { if (!quitting) Clipboard.SetText(result.Text("token")); });
        }
        catch { UI(() => { if (!quitting) Alert("连接凭据不可用或外部实例已变化，请重新连接。"); }); }
        finally { UI(() => { pendingHelpers--; TryFinishExit(); }); }
    }
    private async Task Send(string type, string? id = null)
    {
        await writes.WaitAsync();
        try
        {
            if (guardian == null || guardian.HasExited) throw new InvalidOperationException();
            await guardian.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { version = 1, type, requestId = id ?? Guid.NewGuid().ToString() }));
            await guardian.StandardInput.FlushAsync();
        }
        catch { UI(() => Alert("无法请求 guardian；所属进程树尚未确认退出。")); }
        finally { writes.Release(); }
    }
    protected override void ExitThreadCore()
    {
        quitting = true; address = null;
        if (!owned || treeExited)
        { if (pendingHelpers == 0) base.ExitThreadCore(); else Rebuild("正在等待启动检查结束…"); return; }
        Rebuild(updating ? "正在为更新停止 Gateway…" : "正在停止 Gateway…"); _ = Send("stop");
    }
    /// <summary>保留 UI 和安装互斥标记，直到预检、浏览器授权 helper 与所属 Gateway 都已实际结束。</summary>
    private void TryFinishExit()
    {
        if (quitting && pendingHelpers == 0 && (!owned || treeExited)) base.ExitThreadCore();
    }
    private void SessionEnding(object sender, SessionEndingEventArgs args)
    {
        if ((!owned || treeExited) && pendingHelpers == 0) return;
        args.Cancel = true; UI(ExitThread);
    }
    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            SystemEvents.SessionEnding -= SessionEnding;
            SystemEvents.UserPreferenceChanged -= UserPreferenceChanged;
            // 这里只关闭宿主句柄；guardian 失联后仍有宽限期，不从 UI 直接 Kill Gateway。
            try { guardian?.StandardInput.Close(); } catch { }
            broker?.Dispose(); broker = null;
            icon.Visible = false; icon.Dispose(); trayIcon.Dispose(); menu.Dispose(); dispatcher.Dispose();
        }
        base.Dispose(disposing);
    }
}
