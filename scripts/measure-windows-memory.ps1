param(
  [Parameter(Mandatory)][string]$Executable,
  [Parameter(Mandatory)][string]$Ready,
  [Parameter(Mandatory)][string]$Stop,
  [Parameter(Mandatory)][string]$Samples,
  [switch]$IncludeCpu,
  [string]$InputPgn = '',
  [ValidateRange(8, 12)][int]$MemoryGiB = 8
)

$ErrorActionPreference = 'Stop'
# Launch suspended so that the WebView and any other child start under the same job limit.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

public sealed class ChessoraMemoryJob : IDisposable {
    const uint JobMemory = 0x200;
    const uint KillOnClose = 0x2000;
    const uint CreateSuspended = 4;
    const int ProcessIdList = 3;
    const int ExtendedLimits = 9;
    const int BasicAccounting = 1;

    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedBytes, In, Out, Error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint Id, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr buffer, int size, out int returned);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity,
        IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory,
        ref Startup startup, out ProcessInfo process);

    readonly IntPtr job;
    readonly IntPtr buffer = Marshal.AllocHGlobal(4096);
    public readonly uint Pid;
    public readonly ulong Cap;

    public ChessoraMemoryJob(string exe, ulong bytes, string inputPgn) {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) {
            Marshal.FreeHGlobal(buffer);
            throw new Win32Exception();
        }
        try {
            var limits = new Limits();
            limits.Basic.Flags = JobMemory | KillOnClose;
            limits.JobMemoryLimit = new UIntPtr(bytes);
            if (!SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf<Limits>()))
                throw new Win32Exception();
            Cap = ReadLimits().JobMemoryLimit.ToUInt64();
            var startup = new Startup { Size = Marshal.SizeOf<Startup>() };
            ProcessInfo child;
            var command = new StringBuilder("\"" + exe + "\"");
            if (!String.IsNullOrEmpty(inputPgn)) command.Append(" \"").Append(inputPgn).Append('"');
            if (!CreateProcess(exe, command, IntPtr.Zero,
                    IntPtr.Zero, false, CreateSuspended, IntPtr.Zero,
                    System.IO.Path.GetDirectoryName(exe), ref startup, out child))
                throw new Win32Exception();
            try {
                if (!AssignProcessToJobObject(job, child.Process) || ResumeThread(child.Thread) == uint.MaxValue) {
                    var error = new Win32Exception();
                    TerminateProcess(child.Process, 1);
                    throw error;
                }
                Pid = child.Id;
            } finally {
                CloseHandle(child.Thread);
                CloseHandle(child.Process);
            }
        } catch {
            Dispose();
            throw;
        }
    }

    Limits ReadLimits() {
        int ignored;
        if (!QueryInformationJobObject(job, ExtendedLimits, buffer, Marshal.SizeOf<Limits>(), out ignored))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not read the Windows job memory limits.");
        return Marshal.PtrToStructure<Limits>(buffer);
    }

    public long[] Sample(bool includeCpu) {
        int ignored;
        if (!QueryInformationJobObject(job, ProcessIdList, buffer, 4096, out ignored))
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not list the Windows job processes.");
        int count = Marshal.ReadInt32(buffer, 4);
        long workingSet = 0, privateBytes = 0, appWorkingSet = 0;
        for (int index = 0; index < count; index++) {
            int pid = Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt32();
            try {
                using (var process = Process.GetProcessById(pid)) {
                    workingSet += process.WorkingSet64;
                    privateBytes += process.PrivateMemorySize64;
                    if (pid == Pid) appWorkingSet = process.WorkingSet64;
                }
            } catch (ArgumentException) {
                // The child exited between enumeration and sampling.
            } catch (InvalidOperationException) {
                // The child exited during sampling.
            } catch (Win32Exception) {
                // The job still reports its aggregate commit if a child cannot be sampled.
            }
        }
        var limits = ReadLimits();
        long cpu = 0;
        if (includeCpu) {
            if (!QueryInformationJobObject(job, BasicAccounting, buffer, Marshal.SizeOf<Accounting>(), out ignored))
                throw new Win32Exception();
            var totals = Marshal.PtrToStructure<Accounting>(buffer);
            cpu = totals.UserTime + totals.KernelTime;
        }
        return new long[] { count, workingSet, privateBytes, appWorkingSet, (long)limits.PeakJobMemory.ToUInt64(), cpu };
    }

    public void Dispose() {
        CloseHandle(job);
        Marshal.FreeHGlobal(buffer);
    }
}
'@

$job = [ChessoraMemoryJob]::new($Executable, $MemoryGiB * 1GB, $InputPgn)
$writer = $null
try {
  $writer = [System.IO.StreamWriter]::new($Samples, $false)
  $writer.AutoFlush = $true
  $readyInfo = @{
    pid = $job.Pid
    cap = $job.Cap
    hostRam = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
    logicalProcessors = [Environment]::ProcessorCount
    cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1).Name.Trim()
  } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($Ready, $readyInfo)
  while (-not (Test-Path -LiteralPath $Stop)) {
    $values = $job.Sample([bool]$IncludeCpu)
    $sample = "{0},{1},{2},{3},{4},{5}" -f [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(),
        $values[0], $values[1], $values[2], $values[3], $values[4]
    if ($IncludeCpu) { $sample = "$sample,$($values[5])" }
    $writer.WriteLine($sample)
    Start-Sleep -Milliseconds 250
  }
} finally {
  if ($writer) { $writer.Dispose() }
  $job.Dispose()
}
