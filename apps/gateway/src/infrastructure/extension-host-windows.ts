/** Windows 源码与 SEA 共用 Job guardian；仅使用系统 PowerShell 和 Win32，不依赖已安装 Node。 */
export function windowsExtensionGuardian(gatewayPid: number, hostPid: number): string {
  return `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class KeikoExtensionJob {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long ProcessTime, JobTime; public uint Flags; public UIntPtr Min, Max; public uint Active; public UIntPtr Affinity; public uint Priority, Scheduling; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref Extended info, uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static void Run(uint gatewayPid, uint hostPid) {
    IntPtr parent=IntPtr.Zero, child=IntPtr.Zero, job=IntPtr.Zero;
    try {
      parent=OpenProcess(0x100000, false, gatewayPid);
      child=OpenProcess(0x100101, false, hostPid);
      job=CreateJobObject(IntPtr.Zero, null);
      if(parent==IntPtr.Zero || child==IntPtr.Zero || job==IntPtr.Zero) throw new Exception("ownership unavailable");
      Extended info=new Extended(); info.Basic.Flags=0x2000;
      if(!SetInformationJobObject(job,9,ref info,(uint)Marshal.SizeOf(typeof(Extended))) || !AssignProcessToJobObject(job,child)) throw new Exception("job unavailable");
      Console.WriteLine("ready"); Console.Out.Flush();
      while(WaitForSingleObject(parent,0)==258 && WaitForSingleObject(child,0)==258) Thread.Sleep(100);
    } finally { if(job!=IntPtr.Zero) CloseHandle(job); if(child!=IntPtr.Zero) CloseHandle(child); if(parent!=IntPtr.Zero) CloseHandle(parent); }
  }
}
'@
[KeikoExtensionJob]::Run(${gatewayPid},${hostPid})`
}
