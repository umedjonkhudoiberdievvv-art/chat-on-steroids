import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

it.runIf(process.platform === 'win32')('requires two explicit, valid toggle states and never replays uncertain input', () => {
  const part = (from: string, to: string) => {
    const start = HELPER_SCRIPT.indexOf(from);
    const end = HELPER_SCRIPT.indexOf(to, start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    return HELPER_SCRIPT.slice(start, end);
  };
  // The helper's actual action and validators, with in-memory UIA types.
  // No desktop code, helper loop, native imports or real input are loaded.
  const source = part('function Get-UiErrorMessage(', 'function Get-FingerprintPart(')
    + part('function Act-UiElement(', 'function Find-UiElements(');
  expect(source).not.toMatch(/DllImport|Add-Type|Start-Process/);
  const probe = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
namespace System.Windows.Automation {
  public enum ToggleState { Off, On, Indeterminate }
  public class TogglePattern {
    public static readonly object Pattern = new object(), ToggleStateProperty = new object();
    public int Calls, Native;
    public string First, Second;
    public bool IsEnabled = true;
    public int ProcessId = 1, NativeWindowHandle = 2;
    public TogglePattern Current { get { return this; } }
    public bool TryGetCurrentPattern(object id, out object pattern) {
      pattern = this; return id == Pattern;
    }
    public object GetCurrentPattern(object id) { return Second == "lost" ? null : this; }
    public void Toggle() {
      Calls++;
      if (Second == "timeout") throw new TimeoutException("delivery unknown");
    }
    public object GetCurrentPropertyValue(object id, bool ignoreDefault) {
      if (id != ToggleStateProperty || !ignoreDefault) throw new Exception("bad property lookup");
      string mode = Calls == 0 ? First : Second;
      switch (mode) {
        case "on": return System.Windows.Automation.ToggleState.On;
        case "off": return System.Windows.Automation.ToggleState.Off;
        case "mixed": return System.Windows.Automation.ToggleState.Indeterminate;
        case "invalid": return (System.Windows.Automation.ToggleState)88;
        case "number": return 1;
        case "error": throw new Exception("provider unavailable");
        case "missing": return DBNull.Value;
        default: return null;
      }
    }
    public object ToggleState {
      get {
        object state = GetCurrentPropertyValue(ToggleStateProperty, true);
        // UIA substitutes Indeterminate when the caller permits default values.
        return state == DBNull.Value ? System.Windows.Automation.ToggleState.Indeterminate : state;
      }
    }
  }
}
"@
${source}
$script:UiActionNames = @('toggle')
function Ui-RuntimeKey { return 'key' }
function Assert-InputOwner { }
function Resolve-UiElement { return $script:control }
function Invoke-VerifiedNativeCheck { $script:control.Native++ }
function Check($first, $second, $calls, $success) {
  $script:control = [System.Windows.Automation.TogglePattern]::new()
  $control.First = $first; $control.Second = $second
  $reply = $null; $err = ''
  try { $reply = Act-UiElement @{ action='toggle'; id=1; runtimeKey='key' } } catch { $err = $_.Exception.Message }
  $confirmed = $reply.failover.verified -eq $true -and $reply.route -eq 'uia'
  if ($control.Calls -ne $calls -or $control.Native -ne 0 -or $confirmed -ne $success -or [bool]$err -eq $success) {
    throw "$first->$second calls=$($control.Calls) native=$($control.Native) verified=$confirmed err=$err"
  }
  if (-not $success -and $calls -eq 1 -and $err -notmatch '^POSTCONDITION_FAILED:') { throw "bad failure: $err" }
}
Check 'off' 'on' 1 $true
Check 'on' 'mixed' 1 $true
Check 'mixed' 'off' 1 $true
Check 'off' 'off' 1 $false
Check 'on' 'timeout' 1 $false
foreach ($mode in 'missing','null','invalid','number','error') {
  Check 'off' $mode 1 $false
  Check $mode 'on' 0 $false
}
Check 'off' 'lost' 1 $false
'toggle safety passed'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain('toggle safety passed');
}, 25_000);
