using System.ComponentModel;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace KeikoDesktop;

/// <summary>仅 guardian 持有决定性 Job 句柄；受管 Node 加入 Job 后才恢复执行，禁止后代 breakaway。</summary>
internal sealed class GatewayJob : IDisposable
{
    private readonly SafeFileHandle job;
    private readonly SafeFileHandle process;
    internal readonly StreamWriter Input;
    internal readonly StreamReader Output;
    internal readonly uint Pid;

    internal GatewayJob(string executable, string cli, string cwd, Dictionary<string, string> environment)
    {
        job = Native.CreateJobObjectW(nint.Zero, null);
        AnonymousPipeServerStream? stdin = null, stdout = null;
        SafeFileHandle? stderr = null;
        nint attributes = nint.Zero, handleList = nint.Zero, env = nint.Zero;
        var attributesInitialized = false;
        Native.ProcessInfo child = default;
        try
        {
            // 所有资源创建都落在同一失败清理范围，包含第一根管道或 Job 配置尚未完成的情况。
            if (job.IsInvalid) throw new Win32Exception();
            var limits = new Native.ExtendedLimits();
            limits.Basic.Flags = 0x2000; // KILL_ON_JOB_CLOSE，正常关闭前必须先确认 ActiveProcesses=0。
            if (!Native.SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<Native.ExtendedLimits>())) throw new Win32Exception();
            stdin = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable);
            stdout = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable);
            var security = new Native.Security { Length = Marshal.SizeOf<Native.Security>(), Inherit = true };
            stderr = Native.CreateFileW("NUL", 0x40000000, 3, ref security, 3, 0x80, nint.Zero);
            if (stderr.IsInvalid) throw new Win32Exception();
            var size = nint.Zero;
            Native.InitializeProcThreadAttributeList(nint.Zero, 1, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            if (!Native.InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new Win32Exception();
            attributesInitialized = true;
            handleList = Marshal.AllocHGlobal(nint.Size * 3);
            Marshal.WriteIntPtr(handleList, 0, stdin.ClientSafePipeHandle.DangerousGetHandle());
            Marshal.WriteIntPtr(handleList, nint.Size, stdout.ClientSafePipeHandle.DangerousGetHandle());
            Marshal.WriteIntPtr(handleList, nint.Size * 2, stderr.DangerousGetHandle());
            if (!Native.UpdateProcThreadAttribute(attributes, 0, (nint)0x20002, handleList, (nint)(nint.Size * 3), nint.Zero, nint.Zero)) throw new Win32Exception();
            var startup = new Native.StartupEx();
            startup.Startup.Size = Marshal.SizeOf<Native.StartupEx>();
            startup.Startup.Flags = 0x100;
            startup.Startup.Input = stdin.ClientSafePipeHandle.DangerousGetHandle();
            startup.Startup.Output = stdout.ClientSafePipeHandle.DangerousGetHandle();
            startup.Startup.Error = stderr.DangerousGetHandle();
            startup.Attributes = attributes;
            env = Marshal.StringToHGlobalUni(string.Join('\0', environment.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase).Select(pair => pair.Key + "=" + pair.Value)) + "\0\0");
            var command = new StringBuilder(Quote(executable) + " " + Quote(cli) + " __desktop-gateway");
            if (!Native.CreateProcessW(executable, command, nint.Zero, nint.Zero, true,
                0x08000000 | 0x00000004 | 0x00000400 | 0x00080000, env, cwd, ref startup, out child)) throw new Win32Exception();
            process = new SafeFileHandle(child.Process, true);
            using var thread = new SafeFileHandle(child.Thread, true);
            if (!Native.AssignProcessToJobObject(job, process)) { Native.TerminateProcess(process, 1); throw new Win32Exception(); }
            if (Native.ResumeThread(thread) == uint.MaxValue) { Native.TerminateJobObject(job, 1); throw new Win32Exception(); }
            Pid = child.ProcessId;
            stdin.DisposeLocalCopyOfClientHandle(); stdout.DisposeLocalCopyOfClientHandle();
            Input = new StreamWriter(stdin, new UTF8Encoding(false)) { AutoFlush = true };
            Output = new StreamReader(stdout, new UTF8Encoding(false, true));
        }
        catch
        {
            try { Input?.Dispose(); } catch { }
            try { Output?.Dispose(); } catch { }
            try { stdin?.Dispose(); } catch { }
            try { stdout?.Dispose(); } catch { }
            try { process?.Dispose(); }
            finally { job.Dispose(); }
            throw;
        }
        finally
        {
            stderr?.Dispose();
            if (attributes != nint.Zero)
            {
                if (attributesInitialized) Native.DeleteProcThreadAttributeList(attributes);
                Marshal.FreeHGlobal(attributes);
            }
            if (handleList != nint.Zero) Marshal.FreeHGlobal(handleList);
            if (env != nint.Zero) Marshal.FreeHGlobal(env);
        }
    }

    internal bool RootExited => Native.WaitForSingleObject(process, 0) switch
    {
        0 => true,
        258 => false,
        _ => throw new Win32Exception(),
    };
    internal uint ExitCode { get { if (!Native.GetExitCodeProcess(process, out var code)) throw new Win32Exception(); return code; } }
    internal uint ActiveProcesses
    {
        get
        {
            if (!Native.QueryInformationJobObject(job, 1, out var accounting, (uint)Marshal.SizeOf<Native.Accounting>(), nint.Zero)) throw new Win32Exception();
            return accounting.ActiveProcesses;
        }
    }
    internal void ForceCleanup() { if (!Native.TerminateJobObject(job, 1)) throw new Win32Exception(); }
    /// <summary>释放管道、进程与 Job 句柄；子进程先关闭管道时忽略流刷写异常，确保内核句柄完整收口。</summary>
    public void Dispose()
    {
        try { Input.Dispose(); } catch { }
        try { Output.Dispose(); } catch { }
        try { process.Dispose(); }
        finally { job.Dispose(); }
    }

    /// <summary>按 Win32 argv 规则引用参数，不经过 cmd、PowerShell 或 ShellExecute。</summary>
    private static string Quote(string value)
    {
        var result = new StringBuilder("\""); var slashes = 0;
        foreach (var character in value)
        {
            if (character == '\\') { slashes++; continue; }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes); slashes = 0; result.Append(character);
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }
}

internal static class Native
{
    [StructLayout(LayoutKind.Sequential)] internal struct Security { internal int Length; internal nint Descriptor; [MarshalAs(UnmanagedType.Bool)] internal bool Inherit; }
    [StructLayout(LayoutKind.Sequential)] internal struct Startup
    {
        internal int Size; internal nint Reserved, Desktop, Title; internal uint X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        internal ushort Show, ReservedSize; internal nint ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] internal struct StartupEx { internal Startup Startup; internal nint Attributes; }
    [StructLayout(LayoutKind.Sequential)] internal struct ProcessInfo { internal nint Process, Thread; internal uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] internal struct BasicLimits { internal long ProcessTime, JobTime; internal uint Flags; internal nuint MinWorkingSet, MaxWorkingSet; internal uint ActiveLimit; internal nuint Affinity; internal uint Priority, Scheduling; }
    [StructLayout(LayoutKind.Sequential)] internal struct ExtendedLimits { internal BasicLimits Basic; internal ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; internal nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory; }
    [StructLayout(LayoutKind.Sequential)] internal struct Accounting { internal long User, Kernel, PeriodUser, PeriodKernel; internal uint Faults, TotalProcesses, ActiveProcesses, Terminated; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessBasic { internal nint Reserved, Peb, Reserved2, Reserved3, Pid, ParentPid; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern SafeFileHandle CreateJobObjectW(nint security, string? name);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits value, uint size);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting value, uint size, nint length);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeFileHandle process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern SafeFileHandle CreateFileW(string name, uint access, uint share, ref Security security, uint mode, uint flags, nint template);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool InitializeProcThreadAttributeList(nint list, int count, uint flags, ref nint size);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool UpdateProcThreadAttribute(nint list, uint flags, nint attribute, nint value, nint size, nint previous, nint returned);
    [DllImport("kernel32.dll")] internal static extern void DeleteProcThreadAttributeList(nint list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern bool CreateProcessW(string application, StringBuilder command, nint processSecurity, nint threadSecurity, bool inherit, uint flags, nint environment, string cwd, ref StartupEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(SafeFileHandle thread);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(SafeFileHandle handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool GetExitCodeProcess(SafeFileHandle process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateJobObject(SafeFileHandle job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateProcess(SafeFileHandle process, uint code);
    [DllImport("ntdll.dll")] private static extern int NtQueryInformationProcess(nint process, int kind, out ProcessBasic value, int size, nint returned);
    internal static int ParentPid()
    {
        if (NtQueryInformationProcess((nint)(-1), 0, out var info, Marshal.SizeOf<ProcessBasic>(), nint.Zero) != 0) throw new Win32Exception();
        return checked((int)info.ParentPid);
    }
}
