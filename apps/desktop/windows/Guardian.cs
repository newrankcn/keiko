using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;

namespace KeikoDesktop;

/// <summary>独立进程持有单实例 lease 与 Job；宿主失联先请求停机，30 秒宽限后才强制回收。</summary>
internal static class Guardian
{
    internal static async Task<int> Run(int hostPid, string root, string expectedContext)
    {
        var writeGate = new SemaphoreSlim(1, 1); var commandGate = new SemaphoreSlim(1, 1);
        var forced = false;
        long hostLost = 0, stopped = 0, exiting = 0, orphaned = 0, stoppingAt = 0;
        bool IsHostLost() => Interlocked.Read(ref hostLost) != 0;
        bool IsStopped() => Interlocked.Read(ref stopped) != 0;
        bool IsExiting() => Interlocked.Read(ref exiting) != 0;
        DateTimeOffset? rootExitedAt = null;
        var stopWarning = false;
        var starting = new object(); var cancelled = false; GatewayJob? activeJob = null;
        var commands = Channel.CreateUnbounded<JsonElement>();
        async Task Send(object value)
        {
            if (IsHostLost()) return;
            await writeGate.WaitAsync();
            try { await Console.Out.WriteLineAsync(JsonSerializer.Serialize(value)); await Console.Out.FlushAsync(); }
            catch { Interlocked.Exchange(ref hostLost, 1); Interlocked.CompareExchange(ref orphaned, DateTime.UtcNow.Ticks, 0); }
            finally { writeGate.Release(); }
        }
        async Task Failure(string stage, string message) => await Send(new { version = 1, type = "failure", stage, code = "DESKTOP_GUARDIAN_FAILED", message });
        try
        {
            if (Native.ParentPid() != hostPid) throw new InvalidOperationException("guardian 必须由本次桌面宿主启动。");
            // 耗时预检前监听控制管道，启动决定与取消意图由同一短锁串行化。
            _ = Task.Run(async () =>
            {
                try
                {
                    using var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false, true));
                    await foreach (var item in Package.Frames(reader))
                    {
                        var type = item.Text("type");
                        if (item.GetProperty("version").GetInt32() != 1 || type is not ("stop" or "credential")) throw new InvalidOperationException();
                        lock (starting) if (type == "stop" && activeJob == null) cancelled = true;
                        await commands.Writer.WriteAsync(item);
                    }
                }
                catch { }
                lock (starting) cancelled = true;
                Interlocked.Exchange(ref hostLost, 1); Interlocked.CompareExchange(ref orphaned, DateTime.UtcNow.Ticks, 0);
                commands.Writer.TryComplete();
            });
            var package = new Package();
            var context = await package.Context(root, hostPid, Environment.ProcessId);
            if (context.Text("contextSha256") != expectedContext) throw new InvalidOperationException("启动配置或 GUI 环境已变化，请退出并重新打开应用。");
            root = context.Text("dataRoot");
            if (context.Has("existing")) throw new InvalidOperationException("数据根已有服务，请重新检查并选择连接外部实例。");
            var owner = context.GetProperty("owner"); var launchId = owner.Text("launchId");
            var state = Path.Combine(context.Text("stateDirectory"), "desktop-leases");
            EnsurePrivateDirectory(state);
            FileStream lease;
            try { lease = new FileStream(Path.Combine(state, context.Text("leaseName") + ".lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) { await Send(new { version = 1, type = "lease-busy", message = "同目录桌面实例仍在运行或回收中。" }); return 2; }
            using (lease)
            {
                GatewayJob? created;
                lock (starting)
                {
                    created = cancelled ? null : new GatewayJob(context.Text("node"), context.Text("cli"), context.Text("cwd"),
                        context.GetProperty("environment").EnumerateObject().ToDictionary(item => item.Name, item => item.Value.GetString()!, StringComparer.OrdinalIgnoreCase));
                    activeJob = created;
                }
                if (created == null) { await Send(new { version = 1, type = "tree-exited", launchId, graceful = true, exitCode = 0 }); return 0; }
                using var job = created;
                async Task Command(object value)
                {
                    await commandGate.WaitAsync();
                    try
                    {
                        if (IsExiting()) return;
                        await job.Input.WriteLineAsync(JsonSerializer.Serialize(value));
                    }
                    finally { commandGate.Release(); }
                }
                async Task Stop()
                {
                    Interlocked.CompareExchange(ref stoppingAt, DateTime.UtcNow.Ticks, 0);
                    // 已收到 stopped 或正在收尾时不再写入已关闭的 stdin，避免把管道置入 broken 状态。
                    if (IsStopped() || IsExiting()) return;
                    try
                    {
                        if (!job.RootExited) await Command(new { version = 1, type = "stop", launchId, requestId = Guid.NewGuid().ToString() });
                    }
                    catch { }
                }
                await Command(new { version = 1, type = "start", owner, dataRoot = root });
                var gatewayMessages = Task.Run(async () =>
                {
                    try
                    {
                        await foreach (var item in Package.Frames(job.Output))
                        {
                            if (item.GetProperty("version").GetInt32() != 1) throw new InvalidOperationException("Gateway 控制协议不兼容。");
                            var type = item.Text("type");
                            if (type == "ready")
                            {
                                var gateway = item.GetProperty("gateway"); var identity = item.GetProperty("process");
                                var actual = await package.Helper(["__desktop-process", job.Pid.ToString()]);
                                if (item.Text("launchId") != launchId || identity.GetProperty("pid").GetUInt32() != job.Pid ||
                                    actual.Text("fingerprint") != identity.Text("fingerprint") || gateway.Text("dataRoot") != root || gateway.Text("state") != "ready" ||
                                    gateway.Text("version") != context.GetProperty("bundle").Text("serviceVersion")) throw new InvalidOperationException("Gateway 就绪身份不匹配。");
                                var address = new Uri(item.Text("url"));
                                if (address.Scheme != "http" || address.UserInfo.Length != 0 || address.Query.Length != 0 || address.Fragment.Length != 0 ||
                                    // 控制台路径必须与已核验 Gateway 的实际挂载路径一致。
                                    address.AbsolutePath != (gateway.TryGetProperty("basePath", out var basePath) ? basePath.GetString() : "/") || address.Port != gateway.GetProperty("port").GetInt32() ||
                                    address.Host is not ("localhost" or "127.0.0.1" or "[::1]" or "::1") ||
                                    gateway.Text("host") is not ("localhost" or "127.0.0.1" or "::1")) throw new InvalidOperationException("Gateway 控制台地址无效。");
                            }
                            if (type == "stopped") Interlocked.Exchange(ref stopped, 1);
                            await Send(item);
                        }
                        // Windows 进程退出时 stdout 关闭可能早于进程句柄变为 signaled；已收到 stopped 即为正常收口。
                        if (!IsStopped() && !job.RootExited) { await Failure("starting", "Gateway 私有通道中断，正在请求停机。"); await Stop(); }
                    }
                    catch
                    {
                        if (!IsStopped()) { await Failure("starting", "Gateway 私有消息或进程身份无法核验，已请求停机。"); await Stop(); }
                    }
                });
                _ = Task.Run(async () =>
                {
                    try { await foreach (var item in commands.Reader.ReadAllAsync())
                    {
                        var type = item.Text("type");
                        if (type == "stop") await Stop();
                        else await Command(new { version = 1, type, launchId, requestId = item.Text("requestId") });
                    } }
                    catch { }
                    Interlocked.Exchange(ref hostLost, 1); Interlocked.CompareExchange(ref orphaned, DateTime.UtcNow.Ticks, 0); await Stop();
                });
                while (true)
                {
                    var now = DateTimeOffset.UtcNow;
                    var stopTicks = Interlocked.Read(ref stoppingAt);
                    var lostTicks = Interlocked.Read(ref orphaned);
                    if (job.RootExited && rootExitedAt == null)
                    {
                        rootExitedAt = now;
                    }
                    if (job.RootExited && job.ActiveProcesses == 0)
                    {
                        await gatewayMessages;
                        Interlocked.Exchange(ref exiting, 1);
                        var graceful = IsStopped() && !forced && job.ExitCode == 0;
                        if (!IsStopped()) await Failure("starting", "Gateway 异常退出，退出码 " + job.ExitCode + "；所属 Job 已确认退出。");
                        if (!IsHostLost())
                        {
                            try { await package.Helper(["__desktop-stopped", root, owner.GetRawText(), graceful ? "true" : "false", job.ExitCode.ToString(), "--json"]); }
                            catch { graceful = false; await Failure("stopping", "所属 Job 已退出，但退出交接记录未完成；保留应用供诊断，不能自动更新。"); }
                        }
                        await Send(new { version = 1, type = "tree-exited", launchId, graceful, exitCode = job.ExitCode });
                        return graceful ? 0 : 1;
                    }
                    // 正常停机失败只报告，保持 Job/lease；宿主失联或根进程异常退出才启用兜底。
                    if (!stopWarning && stopTicks != 0 && now.Ticks - stopTicks > TimeSpan.FromSeconds(30).Ticks && !IsHostLost())
                    { stopWarning = true; await Failure("stopping", "Gateway 尚未完成停机，保护状态已保留；可以再次退出重试。"); }
                    if (!forced && ((lostTicks != 0 && now.Ticks - lostTicks > TimeSpan.FromSeconds(30).Ticks) ||
                        (rootExitedAt != null && now - rootExitedAt > TimeSpan.FromSeconds(30))))
                    { forced = true; job.ForceCleanup(); }
                    await Task.Delay(200);
                }
            }
        }
        catch
        {
            await Failure("starting", "桌面 guardian 启动或进程树核验失败；请检查配置、权限及诊断。未确认收口前不要重启实例。");
            return 1;
        }
    }

    /// <summary>lease 目录由当前账号及系统访问；不开放继承 ACL，不修改未知所有者的目录。</summary>
    private static void EnsurePrivateDirectory(string directory)
    {
        var sid = WindowsIdentity.GetCurrent().User!;
        var info = new DirectoryInfo(directory);
        if (!info.Exists) info.Create();
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException("lease 不能经链接访问。");
        var current = info.GetAccessControl();
        if (current.GetOwner(typeof(SecurityIdentifier))?.Value != sid.Value) throw new InvalidOperationException("lease 目录归属不符。");
        var security = new DirectorySecurity(); security.SetOwner(sid); security.SetAccessRuleProtection(true, false);
        foreach (var identity in new[] { sid, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
            security.AddAccessRule(new FileSystemAccessRule(identity, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        info.SetAccessControl(security);
    }
}
