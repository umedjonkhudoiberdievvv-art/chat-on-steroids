import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

it.runIf(process.platform === 'win32')('requires explicit writable UIA evidence before either dispatch and never replays', () => {
  // Run the unchanged set_value branch and its actual predicates. Only the UIA
  // type, element lookup, ownership and write endpoints are in-memory fakes.
  const start = HELPER_SCRIPT.indexOf('function Get-UiErrorMessage(');
  const end = HELPER_SCRIPT.indexOf('function Get-FingerprintPart(', start);
  const act = HELPER_SCRIPT.indexOf('function Act-UiElement(');
  const click = HELPER_SCRIPT.indexOf("  } elseif ($action -eq 'click')", act);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(act).toBeGreaterThan(end);
  expect(click).toBeGreaterThan(act);
  const source = HELPER_SCRIPT.slice(start, end) + HELPER_SCRIPT.slice(act, click) + '  }\n}\n';
  expect(source.replace(/^\s*#.*$/gm, '')).not.toMatch(/DllImport|\[Clf\]|SendInput|Start-Process/);
  const probe = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
namespace System.Windows.Automation {
  public class ElementNotEnabledException : Exception {}
  public class ElementNotAvailableException : Exception {}
  public class ValuePattern {
    public static readonly object Pattern = new object();
    public static readonly object IsReadOnlyProperty = new object();
    public ValuePattern Current { get { return this; } }
    public bool IsEnabled = true;
    public int ProcessId = 1, NativeWindowHandle = 1;
    public int UIAWrites, NativeWrites, Reads, Checks;
    public string First, Second, Value;
    public bool FailDispatch;
    public bool TryGetCurrentPattern(object id, out object result) {
      result = this; return id == Pattern;
    }
    public object GetCurrentPropertyValue(object id, bool ignoreDefault) {
      if (id != IsReadOnlyProperty || !ignoreDefault) throw new Exception("wrong getter");
      return IsReadOnly;
    }
    public object IsReadOnly {
      get {
        switch (++Reads == 1 ? First : Second) {
          case "writable": return false;
          case "readonly": return true;
          case "zero": return 0;
          case "blank": return "";
          case "unsupported": return new object();
          case "denied": throw new UnauthorizedAccessException("mock");
          case "error": throw new System.Runtime.InteropServices.COMException("mock");
          default: return null;
        }
      }
    }
    public void SetValue(string desired) {
      ++UIAWrites;
      if (FailDispatch) throw new Exception("delivery unknown");
      Value = desired;
    }
  }
}
"@
${source}
function Resolve-UiElement { return $script:mock }
function Assert-InputOwner {
  $script:mock.Checks++
  if ($script:mock.Checks -eq 2 -and $script:mock.Second) { throw 'mock transient error before dispatch' }
}
function Set-VerifiedNativeValue { $script:mock.NativeWrites++ }
function Check($first, $second, $fail, $uia, $native, $shouldFail, $reads) {
  $script:mock = [System.Windows.Automation.ValuePattern]::new()
  $mock.First = $first; $mock.Second = $second; $mock.FailDispatch = $fail
  $err = ''
  try { Act-UiElement @{action='set_value'; id=1; value='probe'} } catch { $err = $_.Exception.Message }
  if ($mock.UIAWrites -ne $uia -or $mock.NativeWrites -ne $native -or [bool]$err -ne $shouldFail -or $mock.Reads -ne $reads) {
    throw "first=$first second=$second uia=$($mock.UIAWrites) native=$($mock.NativeWrites) reads=$($mock.Reads) err=$err"
  }
  if ($fail -and $err -notmatch '^POSTCONDITION_FAILED:') { throw "wrong failure: $err" }
  if (($first -eq 'readonly' -or $second -eq 'readonly') -and $err -notmatch '^UI_VALUE_READONLY:') { throw "wrong denial: $err" }
}
Check 'writable' '' $false 1 0 $false 1
Check 'writable' '' $true 1 0 $true 1
foreach ($bad in 'null','zero','blank','unsupported','readonly','denied','error') {
  Check $bad '' $false 0 0 $true 1
  Check 'writable' $bad $false 0 0 $true 2
}
'typed writability checks passed'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain('typed writability checks passed');
}, 25_000);
