import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

function section(start: string, end: string): string {
  const from = HELPER_SCRIPT.indexOf(start);
  const until = HELPER_SCRIPT.indexOf(end, from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(until).toBeGreaterThan(from);
  return HELPER_SCRIPT.slice(from, until);
}

it('gates only the indexed physical fallback and reports a refusal before marking the route', () => {
  const indexed = section('function Act-UiElement(', 'function Find-UiElements(');
  expect(indexed).toMatch(/Assert-Focused \$id\s+\$h = Get-CurrentFallbackHandle \$request \$originalProcess \$originalHandle/);
  expect(indexed).toMatch(/if \(-not \[Clf\]::ClickElement\([^\n]+\$id, \$originalProcess, \$h\)\) \{\s+throw 'FOCUS_FAILED:/);
  expect(indexed).not.toContain('[Clf]::Click(');
  expect(HELPER_SCRIPT).toContain('[Clf]::Click([int]$a.x, [int]$a.y');
});

it.runIf(process.platform === 'win32')('refuses an obscured or changed HWND before sending any buttons', () => {
  // Compile the production guard and dispatch code. No native imports, real
  // windows, cursor, SendInput or foreground changes exist in this probe.
  const methods = section('public static bool IsVerifiedControl(', 'public static bool CanVerifyText(') +
    section('public static void Click(', 'public static void Scroll(');
  expect(methods).not.toContain('DllImport');
  const probe = `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using INPUT = System.UInt32;
public static class HitProbe {
  struct POINT { public int X, Y; }
  struct GUITHREADINFO { public uint cbSize; public IntPtr capture; }
  static string fault;
  static int moves, sends;
  static bool IsWindow(IntPtr h) { return h != IntPtr.Zero; }
  static bool IsWindowVisible(IntPtr h) { return true; }
  static bool IsWindowEnabled(IntPtr h) { return fault != "disabled"; }
  static bool InputIsFocused(long w) { return w == 10 && !(moves > 0 && fault == "focus"); }
  static IntPtr GetAncestor(IntPtr h, uint flag) { return new IntPtr(flag == 2 && fault != "popup" ? 10 : 11); }
  static uint GetWindowThreadProcessId(IntPtr h, out uint pid) {
    pid = moves > 0 && h.ToInt64() == 20 && fault == "pid" ? 99u : 7u; return 1;
  }
  static bool GetGUIThreadInfo(uint id, ref GUITHREADINFO gui) {
    gui.capture = new IntPtr(moves > 0 && fault == "capture" ? 21 : 0); return fault != "unknown";
  }
  static bool GetCursorPos(out POINT p) { p = new POINT { X = fault == "drift" ? 5 : 4, Y = 9 }; return fault != "lost"; }
  static IntPtr WindowFromPoint(POINT p) {
    if (p.X != 4 || p.Y != 9 || fault == "empty") return IntPtr.Zero;
    return new IntPtr(fault == "overlay" || (moves > 0 && fault == "hover") ? 21 : 20);
  }
  static void Move(int x, int y) { moves++; }
  static void ButtonFlags(string b, out uint down, out uint up) { down = 2; up = 4; }
  static uint Mouse(uint flag, int x, int y, uint data) { return flag; }
  static uint SendRaw(uint[] batch) {
    sends++; if (batch.Length != 2 || batch[0] != 2 || batch[1] != 4) throw new Exception("bad pair"); return 2;
  }
  static void Send(uint[] inputs) { throw new Exception("unexpected release"); }
  static Exception Blocked(uint n, int total) { return new Exception("unexpected partial send"); }
  ${methods}
  public static void Check(string scenario, int expectedMoves, int expectedSends) {
    fault = scenario; moves = sends = 0;
    bool ok = ClickElement(4, 9, "left", 1, 10, 7, new IntPtr(fault == "no-hwnd" ? 0 : 20));
    if (ok != (expectedSends == 1) || moves != expectedMoves || sends != expectedSends)
      throw new Exception(scenario + ": moves=" + moves + " sends=" + sends);
  }
}
'@
foreach ($case in 'overlay','popup','empty','unknown','disabled','no-hwnd') { [HitProbe]::Check($case,0,0) }
foreach ($case in 'hover','pid','capture','drift','lost','focus') { [HitProbe]::Check($case,1,0) }
[HitProbe]::Check('clear',1,1)
'hit guard passed'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain('hit guard passed');
}, 25_000);
