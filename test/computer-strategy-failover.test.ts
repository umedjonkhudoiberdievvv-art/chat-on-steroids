import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

// RT-2: when the primary strategy (UI Automation pattern) throws, the next engine must
// really re-execute the action on the control, with evidence of which engine failed and
// which one succeeded. The fixture uses real native Win32 "Button"/"Edit" controls so the
// fallback (BM_CLICK / WM_SETTEXT) has an observable effect; the UIA lookup failure
// is injected before mutation to exercise the safe failover boundary.
describe.runIf(process.platform === 'win32')('Windows strategy failover (RT-2)', () => {
  it('re-executes click and set_value on the Win32 engine after the UIA engine fails', () => {
    const script = HELPER_SCRIPT.slice(0, HELPER_SCRIPT.indexOf('while (($line = [Console]::In.ReadLine())'));
    const probe = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FailoverProbe {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateWindowExW(int exStyle, string className, string windowName, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, StringBuilder l);
  const int WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000;
  public static IntPtr Checkbox(IntPtr parent) { return CreateWindowExW(0, "Button", "probe", WS_CHILD | WS_VISIBLE | 0x00000003, 0, 0, 120, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static IntPtr Push(IntPtr parent) { return CreateWindowExW(0, "Button", "stale", WS_CHILD | WS_VISIBLE, 0, 40, 120, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static IntPtr Edit(IntPtr parent) { return CreateWindowExW(0, "Edit", "", WS_CHILD | WS_VISIBLE | 0x00800000, 0, 80, 200, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static int CheckState(IntPtr button) { return SendMessage(button, 0x00F0, IntPtr.Zero, IntPtr.Zero).ToInt32(); }
  public static string Text(IntPtr edit) { StringBuilder value = new StringBuilder(256); SendMessage(edit, 0x000D, (IntPtr)256, value); return value.ToString(); }
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Width = 400; $form.Height = 300
# Native controls are owned by a hidden fixture; no foreground activation is required.
$null = $form.Handle
try {
  $checkbox = [FailoverProbe]::Checkbox($form.Handle)
  $edit = [FailoverProbe]::Edit($form.Handle)
  # Stand-in for the legacy control: real native handles and a UIA provider that fails.
  # The primary engine throws when asked for its pattern (a real provider failure mode);
  # no toggle/selection/value state exists that could mask the idempotency guard.
  function New-FakeElement([IntPtr]$handle, $patternId) {
    $element = [pscustomobject]@{}
    $current = {
      [pscustomobject]@{ IsEnabled = $true; Name = 'legacy control'; NativeWindowHandle = $handle; ProcessId = $PID; BoundingRectangle = [pscustomobject]@{ X = 0; Y = 0; Width = 100; Height = 20 } }
    }.GetNewClosure()
    $element | Add-Member -MemberType ScriptProperty -Name Current -Value $current
    $element | Add-Member -MemberType ScriptMethod -Name GetRuntimeId -Value { @('k') }
    $patterns = {
      param($id, $ref)
      if ($id.Id -eq $patternId.Id) { throw 'UIA_FAILED: provider refused the pattern' }
      return $false
    }.GetNewClosure()
    $element | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value $patterns
    return $element
  }
  function Resolve-UiElement([int64]$id, [int]$snapshotId, [string]$runtimeKey) { return $script:fakeElement }
  function Assert-InputOwner([int64]$target, $owner, $targetApp, $ownerApp) { }
  function Assert-Focused([int64]$id) { }
  $window = [int64]$form.Handle

  $script:fakeElement = New-FakeElement $checkbox ([System.Windows.Automation.InvokePattern]::Pattern)
  $click = Handle-Request @{ op = 'act'; actions = @(@{ type = 'click_ui'; window = $window; snapshotId = 1; runtimeKey = 'k' }) }
  if ($click.ok -ne $true -or $click.routes[0] -ne 'win32') { throw ('click did not switch engine: ' + ($click | ConvertTo-Json -Depth 6 -Compress)) }
  if ($click.failovers[0].failed -ne 'uia' -or $click.failovers[0].used -ne 'win32' -or 'win32' -notin $click.failovers[0].attempted -or -not $click.failovers[0].verified) { throw ('click failover evidence wrong: ' + ($click.failovers[0] | ConvertTo-Json -Compress)) }
  if ([FailoverProbe]::CheckState($checkbox) -ne 1) { throw 'Win32 engine did not perform BM_CLICK on the legacy button' }

  $script:fakeElement = New-FakeElement $checkbox ([System.Windows.Automation.TogglePattern]::Pattern)
  $toggle = Handle-Request @{ op = 'act'; actions = @(@{ type = 'ui_action'; window = $window; snapshotId = 1; runtimeKey = 'k'; action = 'toggle' }) }
  if ($toggle.ok -ne $true -or $toggle.routes[0] -ne 'win32' -or -not $toggle.failovers[0].verified -or [FailoverProbe]::CheckState($checkbox) -ne 0) { throw ('explicit Toggle fallback did not verify: ' + ($toggle | ConvertTo-Json -Depth 6 -Compress)) }

  $script:fakeElement = New-FakeElement $edit ([System.Windows.Automation.ValuePattern]::Pattern)
  $set = Handle-Request @{ op = 'act'; actions = @(@{ type = 'set_value_ui'; window = $window; snapshotId = 1; runtimeKey = 'k'; value = 'failover-text' }) }
  if ($set.ok -ne $true -or $set.routes[0] -ne 'win32') { throw ('set_value did not switch engine: ' + ($set | ConvertTo-Json -Depth 6 -Compress)) }
  if ($set.failovers[0].failed -ne 'uia' -or $set.failovers[0].used -ne 'win32' -or 'win32' -notin $set.failovers[0].attempted -or -not $set.failovers[0].verified) { throw ('set_value failover evidence wrong: ' + ($set.failovers[0] | ConvertTo-Json -Compress)) }
  if ([FailoverProbe]::Text($edit) -ne 'failover-text') { throw 'Win32 engine did not perform WM_SETTEXT on the legacy edit' }
  Write-Output 'WINDOWS_FAILOVER_PROBE_OK'
} finally {
  $form.Close(); $form.Dispose()
}
`;
    const dir = mkdtempSync(path.join(tmpdir(), 'cos-failover-test-'));
    try {
      const file = path.join(dir, 'probe.ps1');
      writeFileSync(file, script + probe, 'utf8');
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        encoding: 'utf8', timeout: 120_000, windowsHide: true
      });
      expect(result.error, `${result.error?.message ?? ''} ${result.signal ?? ''} ${result.stderr}`).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain('WINDOWS_FAILOVER_PROBE_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);

  // RT-2 safety defects: a denial must never become a failover trigger, an
  // empty fingerprint must never authorise repeating a dispatched click, and
  // owner or native-handle proof is rechecked immediately before any
  // alternative write. The fixtures are real controls: a genuinely read-only
  // Edit (ES_READONLY) for the readonly case, a real writable Edit for the
  // owner case, and a real checkbox Button whose BM_CLICK effect is observable.
  // Pattern dispatch and fingerprint reads are stand-in script methods, as in
  // the test above, because PowerShell cannot fabricate UIA pattern objects;
  // the override points (Resolve-UiElement, Assert-InputOwner,
  // Get-UiElementFingerprint) are the helper's own seams.
  it('fails closed on denials, insufficient fingerprints and owner changes before any alternative write', () => {
    // Keep real child HWNDs, bounds, process/owner checks, ClickElement and ClickCore.
    // A hosted runner need not have an interactive desktop. Model only the OS view
    // of the pointer/foreground and record the actual packets instead of moving it.
    let script = HELPER_SCRIPT.slice(0, HELPER_SCRIPT.indexOf('while (($line = [Console]::In.ReadLine())'));
    const desktop: Record<string, string> = {
      'IntPtr GetForegroundWindow()': 'return ProbeWindow;',
      'bool IsWindowVisible(IntPtr h)': 'return h == ProbeWindow || h == ProbeButton;',
      'bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info)': 'info.capture = IntPtr.Zero; return true;',
      'bool GetCursorPos(out POINT p)': 'p = ProbeCursor; return true;',
      // 65536 pixels maps each coordinate exactly to its SendInput value. No button swap.
      'int GetSystemMetrics(int index)': 'return index == 78 || index == 79 ? 65536 : 0;',
      'IntPtr WindowFromPoint(POINT p)': String.raw`
        RECT r;
        if (ProbeCovered || !GetWindowRect(ProbeButton, out r) ||
            p.X != (r.Left + r.Right) / 2 || p.Y != (r.Top + r.Bottom) / 2) return IntPtr.Zero;
        return ProbeButton;`,
      'uint SendInput(uint n, INPUT[] inputs, int size)': String.raw`
        foreach (INPUT i in inputs) {
          if (i.type != INPUT_MOUSE) throw new Exception("unexpected keyboard packet");
          if ((i.u.mi.dwFlags & MOUSEEVENTF_MOVE) != 0) {
            ProbeMoves++; ProbeCursor = new POINT { X = i.u.mi.dx, Y = i.u.mi.dy };
          } else ProbeButtons.Add(i.u.mi.dwFlags);
        }
        return n;`
    };
    for (const [signature, body] of Object.entries(desktop)) {
      const decl = `static extern ${signature};`;
      const match = script.indexOf(decl);
      expect(match, signature).toBeGreaterThan(0);
      const start = script.lastIndexOf('[DllImport("user32.dll"', match);
      expect(script.slice(start, match).trim()).toMatch(/^\[DllImport\([^\n]+\)\]$/);
      script = script.slice(0, start) + `static ${signature} { ${body} }` + script.slice(match + decl.length);
    }
    script = script.replace('public static class Clf {', `public static class Clf {
      public static IntPtr ProbeWindow, ProbeButton;
      public static bool ProbeCovered;
      public static int ProbeMoves;
      public static List<uint> ProbeButtons = new List<uint>();
      static POINT ProbeCursor;`);
    expect(script).not.toContain('extern uint SendInput(');
    const probe = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FailoverProbe {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateWindowExW(int exStyle, string className, string windowName, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, StringBuilder l);
  const int WS_CHILD = 0x40000000, WS_VISIBLE = 0x10000000;
  public static IntPtr Checkbox(IntPtr parent) { return CreateWindowExW(0, "Button", "probe", WS_CHILD | WS_VISIBLE | 0x00000003, 0, 0, 120, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static IntPtr Edit(IntPtr parent) { return CreateWindowExW(0, "Edit", "", WS_CHILD | WS_VISIBLE | 0x00800000, 0, 80, 200, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static IntPtr ReadonlyEdit(IntPtr parent) { return CreateWindowExW(0, "Edit", "", WS_CHILD | WS_VISIBLE | 0x00800000 | 0x00000800, 0, 120, 200, 30, parent, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero); }
  public static string RectOf(IntPtr h) { RECT r; if (!GetWindowRect(h, out r)) return ""; return string.Join(",", r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top); }
  public static int CheckState(IntPtr button) { return SendMessage(button, 0x00F0, IntPtr.Zero, IntPtr.Zero).ToInt32(); }
  public static string Text(IntPtr edit) { StringBuilder value = new StringBuilder(256); SendMessage(edit, 0x000D, (IntPtr)256, value); return value.ToString(); }
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Width = 400; $form.Height = 300
$form.StartPosition = 'Manual'; $form.Location = [Drawing.Point]::new(50,50)
try {
  $checkbox = [FailoverProbe]::Checkbox($form.Handle)
  [Clf]::ProbeWindow = $form.Handle; [Clf]::ProbeButton = $checkbox
  $edit = [FailoverProbe]::Edit($form.Handle)
  $readonlyEdit = [FailoverProbe]::ReadonlyEdit($form.Handle)
  $script:OwnerCalls = 0
  $script:OwnerThrowAt = -1
  $script:FpCalls = 0
  $script:FpBefore = ''
  $script:FpAfter = ''
  function Assert-InputOwner([int64]$target, $owner, $targetApp, $ownerApp) {
    $script:OwnerCalls += 1
    if ($script:OwnerThrowAt -ge 0 -and $script:OwnerCalls -ge $script:OwnerThrowAt) { throw 'WINDOW_APP_MISMATCH: input target no longer belongs to the observed application' }
  }
  function Resolve-UiElement([int64]$id, [int]$snapshotId, [string]$runtimeKey) { return $script:fakeSafetyElement }
  function Get-UiElementFingerprint($element) {
    $script:FpCalls += 1
    if ($script:FpCalls -le 1) { return $script:FpBefore }
    return $script:FpAfter
  }
  function Reset-SafetyState {
    $script:OwnerCalls = 0
    $script:OwnerThrowAt = -1
    $script:FpCalls = 0
    $script:FpBefore = ''
    $script:FpAfter = ''
  }
  function New-SafetyFakeElement([IntPtr]$handle, [string]$boundsText, [string]$mode) {
    $element = [pscustomobject]@{}
    $parts = $boundsText -split ','
    $bounds = [pscustomobject]@{ X = [int]$parts[0]; Y = [int]$parts[1]; Width = [int]$parts[2]; Height = [int]$parts[3] }
    $current = {
      [pscustomobject]@{ IsEnabled = $true; Name = 'legacy control'; NativeWindowHandle = $handle; ProcessId = $PID; BoundingRectangle = $bounds }
    }.GetNewClosure()
    $element | Add-Member -MemberType ScriptProperty -Name Current -Value $current
    $element | Add-Member -MemberType ScriptMethod -Name GetRuntimeId -Value { @('k') }
    $patterns = {
      param($id, $ref)
      if ($mode -eq 'invoke' -and $id.Id -eq [System.Windows.Automation.InvokePattern]::Pattern.Id) { return $true }
      if ($mode -eq 'toggle' -and $id.Id -eq [System.Windows.Automation.TogglePattern]::Pattern.Id) { return $true }
      if ($mode -eq 'lookup' -and $id.Id -eq [System.Windows.Automation.InvokePattern]::Pattern.Id) { throw 'UIA_FAILED: lookup failed before dispatch' }
      return $false
    }.GetNewClosure()
    $element | Add-Member -MemberType ScriptMethod -Name TryGetCurrentPattern -Value $patterns
    return $element
  }
  $window = [int64]$form.Handle

  # Readonly must not fall over: the real ES_READONLY edit exposes no
  # ValuePattern, so the Win32 style is its only read-only signal, and
  # WM_SETTEXT must never be sent to it.
  $null = [Clf]::SetTextAt($readonlyEdit, 'original')
  $readonlyElement = [System.Windows.Automation.AutomationElement]::FromHandle($readonlyEdit)
  $script:fakeSafetyElement = $readonlyElement
  Reset-SafetyState
  $readonlyKey = Ui-RuntimeKey $readonlyElement
  $readonlyResult = Handle-Request @{ op = 'act'; actions = @(@{ type = 'set_value_ui'; window = $window; snapshotId = 1; runtimeKey = $readonlyKey; value = 'should-not-land' }) }
  if ($readonlyResult.ok -ne $false -or $readonlyResult.error_code -ne 'UI_VALUE_READONLY') { throw ('readonly set_value must be refused as UI_VALUE_READONLY: ' + ($readonlyResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([FailoverProbe]::Text($readonlyEdit) -ne 'original') { throw 'readonly set_value fell over to WM_SETTEXT' }

  # Insufficient fingerprint must not repeat a click: the invoke pattern is
  # dispatched and fails, and the before/after fingerprint is empty, so the
  # click may already have landed and must not be re-executed anywhere.
  $script:fakeSafetyElement = New-SafetyFakeElement $checkbox '0,0,120,30' 'invoke'
  Reset-SafetyState
  $clickResult = Handle-Request @{ op = 'act'; actions = @(@{ type = 'click_ui'; window = $window; snapshotId = 1; runtimeKey = 'k' }) }
  if ($clickResult.ok -ne $false) { throw ('dispatched invoke with an empty fingerprint must fail closed: ' + ($clickResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([FailoverProbe]::CheckState($checkbox) -ne 0) { throw 'click was repeated on a fallback engine after a dispatched failure with no covering fingerprint' }

  # An unchanged fingerprint cannot rule out deferred mutation or external
  # side effects. A dispatched failure must not be retried even then.
  $script:fakeSafetyElement = New-SafetyFakeElement $checkbox '0,0,120,30' 'toggle'
  Reset-SafetyState
  $script:FpBefore = 'toggle=Off'
  $script:FpAfter = 'toggle=Off'
  $toggleResult = Handle-Request @{ op = 'act'; actions = @(@{ type = 'click_ui'; window = $window; snapshotId = 1; runtimeKey = 'k' }) }
  if ($toggleResult.ok -ne $false -or $toggleResult.error_code -ne 'POSTCONDITION_FAILED') { throw ('dispatched toggle failure must remain unconfirmed: ' + ($toggleResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([FailoverProbe]::CheckState($checkbox) -ne 0) { throw 'ambiguous toggle was repeated through BM_CLICK' }

  # Owner mismatch must not write. The lookup fails before dispatch; the fourth
  # ownership check is the first fallback check.
  $script:fakeSafetyElement = New-SafetyFakeElement $checkbox '0,0,120,30' 'lookup'
  Reset-SafetyState
  $script:FpBefore = 'toggle=Off'
  $script:FpAfter = 'toggle=Off'
  $script:OwnerThrowAt = 4
  $ownerResult = Handle-Request @{ op = 'act'; actions = @(@{ type = 'click_ui'; window = $window; snapshotId = 1; runtimeKey = 'k' }) }
  if ($ownerResult.ok -ne $false -or $ownerResult.error_code -ne 'WINDOW_APP_MISMATCH') { throw ('owner mismatch before fallback must refuse the write: ' + ($ownerResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([FailoverProbe]::CheckState($checkbox) -ne 0) { throw 'click was written after the window owner changed' }

  # The same refusal inside the primary set_value attempt (fourth call: two
  # dispatcher checks, entry check, then the check inside the try) must not be
  # laundered into a WM_SETTEXT write either.
  $null = [Clf]::SetTextAt($edit, 'before')
  $writableElement = [System.Windows.Automation.AutomationElement]::FromHandle($edit)
  $script:fakeSafetyElement = $writableElement
  $writableKey = Ui-RuntimeKey $writableElement
  Reset-SafetyState
  $script:OwnerThrowAt = 4
  $ownerSetResult = Handle-Request @{ op = 'act'; actions = @(@{ type = 'set_value_ui'; window = $window; snapshotId = 1; runtimeKey = $writableKey; value = 'after' }) }
  if ($ownerSetResult.ok -ne $false -or $ownerSetResult.error_code -ne 'WINDOW_APP_MISMATCH') { throw ('owner mismatch inside set_value must refuse the write: ' + ($ownerSetResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([FailoverProbe]::Text($edit) -ne 'before') { throw 'set_value fell over to WM_SETTEXT after an owner mismatch' }

  # Button semantics survive the no-pattern path: a right click on a Button
  # control must go to physical input as a right click, never degrade to the
  # left-button BM_CLICK activation.
  $rectText = [FailoverProbe]::RectOf($checkbox)
  $script:fakeSafetyElement = New-SafetyFakeElement $checkbox $rectText 'none'
  Reset-SafetyState
  $rightRequest = @{ op = 'act'; actions = @(@{ type = 'click_ui'; window = $window; snapshotId = 1; runtimeKey = 'k'; button = 'right'; count = 1 }) }
  [Clf]::ProbeCovered = $true
  $covered = Handle-Request $rightRequest
  if ($covered.ok -ne $false -or $covered.error_code -ne 'FOCUS_FAILED' -or [Clf]::ProbeMoves -ne 0 -or [Clf]::ProbeButtons.Count -ne 0) { throw 'covered target must refuse before motion or buttons' }
  [Clf]::ProbeCovered = $false
  $rightResult = Handle-Request $rightRequest
  if ($rightResult.ok -ne $true -or $rightResult.routes[0] -ne 'sendinput') { throw ('right click must stay on SendInput: ' + ($rightResult | ConvertTo-Json -Depth 6 -Compress)) }
  if ([Clf]::ProbeMoves -ne 1 -or ([Clf]::ProbeButtons -join ',') -ne '8,16') { throw 'expected exactly one move and one right-down/right-up pair' }
  if ([FailoverProbe]::CheckState($checkbox) -ne 0) { throw 'right click was degraded to a BM_CLICK activation' }
  Write-Output 'WINDOWS_FAILOVER_SAFETY_PROBE_OK'
} finally {
  $form.Close(); $form.Dispose()
}
`;
    const dir = mkdtempSync(path.join(tmpdir(), 'cos-failover-safety-test-'));
    try {
      const file = path.join(dir, 'probe.ps1');
      writeFileSync(file, script + probe, 'utf8');
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        encoding: 'utf8', timeout: 120_000, windowsHide: true
      });
      expect(result.error, `${result.error?.message ?? ''} ${result.signal ?? ''} ${result.stderr}`).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain('WINDOWS_FAILOVER_SAFETY_PROBE_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 130_000);
});

// Focus and ownership are native behaviour, so the probe drives the helper script's own
// functions against real windows: a dead handle, a never-activatable window, and a child
// control whose only real owner is its own top-level window.
describe.runIf(process.platform === 'win32')('Windows focus and ownership', () => {
  it('bounds the escalating focus retry, refuses dead handles at once and rejects a foreign owner', () => {
    const script = HELPER_SCRIPT.slice(0, HELPER_SCRIPT.indexOf('while (($line = [Console]::In.ReadLine())'));
    const probe = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FocusProbe {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateWindowExW(int exStyle, string className, string windowName, int style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr window);
}
'@
$form = New-Object System.Windows.Forms.Form
$form.Width = 400; $form.Height = 300
$form.Show(); [System.Windows.Forms.Application]::DoEvents()
$foreign = New-Object System.Windows.Forms.Form
$foreign.Width = 300; $foreign.Height = 200
$foreign.Show(); [System.Windows.Forms.Application]::DoEvents()
# WS_EX_NOACTIVATE: visible, real, and unable to ever take the foreground.
$noactivate = [FocusProbe]::CreateWindowExW(0x08000000, 'STATIC', 'probe', (0x80000000 -bor 0x10000000), 10, 10, 120, 60, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
try {
  $window = [int64]$form.Handle

  # A dead handle is refused at once: no amount of retrying can activate it.
  $dead = [Diagnostics.Stopwatch]::StartNew()
  $deadResult = Handle-Request @{ op = 'focus'; id = 999999999 }
  if ($deadResult.focused -ne $false) { throw 'a nonexistent window reported focus success' }
  if ($dead.ElapsedMilliseconds -ge 500) { throw ('dead handle spent ' + $dead.ElapsedMilliseconds + ' ms in the focus schedule') }

  # The happy path is unchanged: a foreground window returns without any poll, and the
  # default schedule is the escalating one with the first poll still at 250 ms.
  $script:FocusPollMs = $null
  $null = [Clf]::Focus($window)
  $happy = [Diagnostics.Stopwatch]::StartNew()
  $happyFocused = Try-Focus $window
  $happyMs = $happy.ElapsedMilliseconds
  if (($script:FocusPollMs -join ',') -ne '250,750,2000') { throw ('unexpected focus poll schedule: ' + ($script:FocusPollMs -join ',')) }
  if ([Clf]::InputIsFocused($window) -and (-not $happyFocused -or $happyMs -ge 100)) { throw ('happy path focus took ' + $happyMs + ' ms or failed') }

  # A window that can never come forward still consumes exactly the schedule and stops at
  # its end. Shrunk here so the test stays fast; the shape is what is under test.
  $script:FocusPollMs = @(40, 60, 80)
  $bounded = [Diagnostics.Stopwatch]::StartNew()
  $focused = Try-Focus $noactivate.ToInt64()
  $elapsed = $bounded.ElapsedMilliseconds
  $script:FocusPollMs = @(250, 750, 2000)
  if ($focused) { throw 'a no-activate window reported focus success' }
  if ($elapsed -lt 150 -or $elapsed -ge 1500) { throw ('focus retry schedule ran ' + $elapsed + ' ms for a 180 ms schedule') }

  # Ownership proof: a child control belongs to its own top-level window, never to
  # another one, and input aimed at a foreign owner is refused before any write.
  $child = [FocusProbe]::CreateWindowExW(0, 'STATIC', 'child', (0x40000000 -bor 0x10000000), 0, 0, 60, 20, $form.Handle, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
  if (-not [Clf]::BelongsToWindow($child.ToInt64(), $window)) { throw 'a child control was not recognised as belonging to its window' }
  if ([Clf]::BelongsToWindow($child.ToInt64(), $foreign.Handle.ToInt64())) { throw 'a child control was accepted as belonging to a foreign window' }
  $refused = $false
  try { Assert-InputOwner $window ([int64]$foreign.Handle) } catch {
    if ($_.Exception.Message -notmatch '^RELATED_WINDOW_GONE:') { throw }
    $refused = $true
  }
  if (-not $refused) { throw 'input aimed at a foreign window owner was accepted' }
  Assert-InputOwner $window $window
  Write-Output 'WINDOWS_FOCUS_OWNERSHIP_PROBE_OK'
} finally {
  if ($noactivate -ne [IntPtr]::Zero) { [void][FocusProbe]::DestroyWindow($noactivate) }
  $foreign.Close(); $foreign.Dispose()
  $form.Close(); $form.Dispose()
}
`;
    const dir = mkdtempSync(path.join(tmpdir(), 'cos-focus-test-'));
    try {
      const file = path.join(dir, 'probe.ps1');
      writeFileSync(file, script + probe, 'utf8');
      const result = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], {
        encoding: 'utf8', timeout: 60_000, windowsHide: true
      });
      expect(result.error, `${result.error?.message ?? ''} ${result.signal ?? ''} ${result.stderr}`).toBeUndefined();
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(result.stdout).toContain('WINDOWS_FOCUS_OWNERSHIP_PROBE_OK');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 70_000);
});
