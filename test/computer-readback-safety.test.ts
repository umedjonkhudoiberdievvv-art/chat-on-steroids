import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { HELPER_SCRIPT } from '../src/main/computer/helper.js';

it('uses exact uncoerced readback for both channels and the no-replay branch', () => {
  expect(HELPER_SCRIPT).toContain('Test-ExactUiValue $after $desired');
  expect(HELPER_SCRIPT).toContain('Test-ExactUiValue $value.Current.Value $desired');
  expect(HELPER_SCRIPT).toContain('$current = $value.Current.Value');
  expect(HELPER_SCRIPT).toContain('$dispatched -and (Test-ExactUiValue $current $desired)');
  expect(HELPER_SCRIPT).toContain('if (Test-UiDenialError $primaryError) { throw $primaryError }');
  expect(HELPER_SCRIPT).toContain('if ($null -ne $patternError -and (Test-UiDenialError $patternError)) { throw $patternError }');
});

it.runIf(process.platform === 'win32')('distinguishes exact text, missing evidence, transient errors and UIA denials', () => {
  // Pure predicates only. No helper loop, native methods, windows or user input.
  const from = HELPER_SCRIPT.indexOf('function Get-UiErrorMessage(');
  const to = HELPER_SCRIPT.indexOf('function Get-FingerprintPart(', from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  const predicates = HELPER_SCRIPT.slice(from, to);
  expect(predicates).not.toMatch(/DllImport|\[Clf\]|SendInput\(/);
  const probe = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
${predicates}
$nfc = [string][char]0xe9
$nfd = 'e' + [char]0x301
if (Test-ExactUiValue $nfd $nfc) { throw 'NFD accepted for NFC' }
if (Test-ExactUiValue $null '') { throw 'missing readback accepted for empty text' }
if (Test-ExactUiValue 'Text' 'text') { throw 'case mismatch accepted' }
if (-not (Test-ExactUiValue '' '')) { throw 'real empty readback rejected' }
if (-not (Test-ExactUiValue $nfd $nfd)) { throw 'identical Unicode rejected' }
function Check-Denial($exception, $expected) {
  try { throw $exception } catch {
    if ((Test-UiDenialError $_) -ne $expected) { throw "wrong denial classification: $($exception.HResult)" }
  }
}
Check-Denial ([System.Windows.Automation.ElementNotEnabledException]::new('fixture')) $true
Check-Denial ([System.Windows.Automation.ElementNotAvailableException]::new('fixture')) $true
foreach ($hr in -2147024891, -2147220992, -2147220991) {
  Check-Denial ([System.Runtime.InteropServices.COMException]::new('fixture', $hr)) $true
}
Check-Denial ([System.Runtime.InteropServices.COMException]::new('fixture', -2147467259)) $false
'readback safety passed'`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probe],
    { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain('readback safety passed');
}, 25_000);
