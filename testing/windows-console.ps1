# For tests on Windows: types into the console of another process, or presses Ctrl-C there.
#   powershell -File testing\windows-console.ps1 <process id> ctrl-c
#   powershell -File testing\windows-console.ps1 <process id> type <text as base64 of UTF-8>
# The process needs a console of its own, or everything that shares it gets the keys too.
param([uint32]$Id, [string]$What, [string]$Text)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class Con {
  [StructLayout(LayoutKind.Explicit, CharSet = CharSet.Unicode)]
  struct Record {
    [FieldOffset(0)] public ushort Type;
    [FieldOffset(4)] public int Down;
    [FieldOffset(8)] public ushort Repeat;
    [FieldOffset(10)] public ushort Key;
    [FieldOffset(12)] public ushort Scan;
    [FieldOffset(14)] public char Char;
    [FieldOffset(16)] public uint Control;
  }
  [DllImport("kernel32", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32", SetLastError = true)] static extern bool AttachConsole(uint id);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint what, uint group);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool WriteConsoleInput(IntPtr console, Record[] records, uint count, out uint written);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static void Attach(uint id) { FreeConsole(); Check(AttachConsole(id)); }
  public static void CtrlC() { Check(SetConsoleCtrlHandler(IntPtr.Zero, true)); Check(GenerateConsoleCtrlEvent(0, 0)); }
  public static void Type(string text) {
    IntPtr console = CreateFile("CONIN$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    Check(console != new IntPtr(-1));
    foreach (char c in text) {
      Record r = new Record { Type = 1, Down = 1, Repeat = 1, Char = c == '\x7f' ? '\b' : c, Key = (ushort)(c == '\r' ? 13 : c == '\x7f' ? 8 : c == '\x03' ? 67 : 0), Control = c == '\x03' ? 8u : 0u };
      Record up = r; up.Down = 0;
      uint n; Check(WriteConsoleInput(console, new[] { r, up }, 2, out n));
    }
  }
}
'@
[Con]::Attach($Id)
if ($What -eq 'ctrl-c') { [Con]::CtrlC() } else { [Con]::Type([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Text))) }
