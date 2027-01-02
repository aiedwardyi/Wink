using System;
using System.Runtime.InteropServices;

public static class GiveWay {
    const uint PriorityClass = 0x20, BreakawayOk = 0x800, BelowNormal = 0x4000;
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minimumWorkingSet, maximumWorkingSet;
        public uint activeProcesses;
        public UIntPtr affinity;
        public uint priority, scheduling;
        public ulong readOperations, writeOperations, otherOperations, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
    }
    [DllImport("kernel32")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32")] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
    [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static bool Join() {
        var limits = new Limits { flags = PriorityClass | BreakawayOk, priority = BelowNormal };
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return false;
        try {
            return SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits))
                && AssignProcessToJobObject(job, GetCurrentProcess());
        } finally { CloseHandle(job); }
    }
}
