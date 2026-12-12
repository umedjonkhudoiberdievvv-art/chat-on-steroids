import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

it.runIf(process.platform === 'win32')('preserves one-shot legacy Edit fallback only with independently verified native evidence', () => {
  const part = (from: string, to: string) => {
    const start = HELPER_SCRIPT.indexOf(from);
    const end = HELPER_SCRIPT.indexOf(to, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return HELPER_SCRIPT.slice(start, end);
  };
  // Extract the actual helper. No Win32 declarations, external windows or input.
  const csharp = part('  static string NativeClass(', '  public static int AutoCheckStyle(')
    + part('  public static bool IsReadOnlyTextControl(', '  public struct POINT');
  const script = part('function Get-UiErrorMessage(', 'function Get-FingerprintPart(')
    + part('function Get-VerifiedNativeHandle(', 'function Invoke-VerifiedNativeCheck(')
    + part('function Act-UiElement(', "  } elseif ($action -eq 'click')") + '  }\n  return $evidence\n}\n';
  expect(csharp + script).not.toMatch(/DllImport|SendInput\(|Start-Process|Add-Type/);
  const probe = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Text;
namespace System.Windows.Automation {
  public class ElementNotEnabledException : Exception {}
  public class ElementNotAvailableException : Exception {}
  public class ValuePattern { public static readonly object Pattern = new object(); }
}
public class LegacyEdit {
  public LegacyEdit Current { get { return this; } }
  public bool IsEnabled = true;
  public int NativeWindowHandle = 2, ProcessId = 7;
  public bool TryGetCurrentPattern(object id, out object result) {
    result = null;
    if (Clf.Mode == "denied") throw new UnauthorizedAccessException("denied");
    if (Clf.Mode == "gone") throw new System.Windows.Automation.ElementNotAvailableException();
    if (Clf.Mode == "transient") throw new System.Runtime.InteropServices.COMException("transient");
    return false;
  }
}
public static class Clf {
  const uint BoundedMessageFlags = 0, BoundedMessageMs = 500;
  public static string Mode, Value;
  public static int Writes, Reads;
  static bool IsWindow(IntPtr h) { return h == (IntPtr)1 || h == (IntPtr)2; }
  static bool IsWindowEnabled(IntPtr h) { return Mode != "disabled"; }
  static IntPtr GetAncestor(IntPtr h, int flag) { return Mode == "reparented" ? IntPtr.Zero : (IntPtr)1; }
  static uint GetWindowThreadProcessId(IntPtr h, out uint p) { p = Mode == "foreign" ? 8u : 7u; return 1; }
  static int GetClassNameW(IntPtr h, StringBuilder sb, int max) { return sb.Append(Mode == "not-edit" ? "Button" : "Edit").Length; }
  static int GetWindowLong(IntPtr h, int index) {
    if (Mode == "unknown" || (Mode == "lost" && Reads > 0)) return 0;
    return 0x40000000 | (Mode == "readonly" ? 0x800 : Mode == "password" ? 0x20 : 0);
  }
  static IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, object arg, uint f, uint ms, out IntPtr result) {
    result = (IntPtr)Value.Length;
    if (msg == 14 && Mode == "unreadable") return IntPtr.Zero;
    if (msg == 13) { Reads++; ((StringBuilder)arg).Append(Value); }
    if (msg == 12) {
      Writes++;
      Value = Mode == "mismatch" ? "PROBE" : (string)arg;
      result = (IntPtr)1;
      if (Mode == "uncertain") return IntPtr.Zero;
    }
    return (IntPtr)1;
  }
${csharp}
}
"@
${script}
function Resolve-UiElement { return $script:edit }
function Assert-InputOwner { }
function Ui-RuntimeKey { return 'id' }
function Check($mode, $writes, $code) {
  [Clf]::Mode = $mode; [Clf]::Writes = 0; [Clf]::Reads = 0; [Clf]::Value = ''
  $script:edit = [LegacyEdit]::new()
  $err = ''; $result = $null
  try { $result = Act-UiElement @{action='set_value'; id=1; runtimeKey='id'; value='probe'} }
  catch { $err = $_.Exception.Message }
  if ([Clf]::Writes -ne $writes -or [bool]$err -ne [bool]$code -or ($code -and $err -notmatch $code)) {
    throw "$mode writes=$([Clf]::Writes) reads=$([Clf]::Reads) error=$err"
  }
  if (-not $code) {
    if ([Clf]::Value -cne 'probe' -or [Clf]::Reads -ne 2 -or -not $result.verified -or $result.used -ne 'win32') { throw "bad verification: $mode" }
    if ($mode -eq 'legacy' -and ($result.failed -or ($result.attempted -join ',') -ne 'win32')) { throw 'invented UIA fault' }
    if ($mode -eq 'transient' -and ($result.failed -ne 'uia' -or ($result.attempted -join ',') -ne 'uia,win32')) { throw 'missing fallback evidence' }
  }
}
Check 'legacy' 1 ''
Check 'transient' 1 ''
foreach ($mode in 'denied','gone') { Check $mode 0 '.' }
foreach ($mode in 'disabled','foreign','reparented') { Check $mode 0 '^UI_HANDLE_MISMATCH:' }
Check 'readonly' 0 '^UI_VALUE_READONLY:'
foreach ($mode in 'password','not-edit','unreadable') { Check $mode 0 '^UI_VALUE_UNSUPPORTED:' }
foreach ($mode in 'mismatch','uncertain') { Check $mode 1 '^POSTCONDITION_FAILED:' }
foreach ($mode in 'unknown','lost') { Check $mode 0 '^UI_VALUE_(READONLY|UNSUPPORTED):' }
'legacy edit safety passed'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain('legacy edit safety passed');
}, 25_000);
