/**
 * The Windows side of computer use, as one PowerShell script.
 *
 * Everything that needs the Win32 API lives here rather than in a native module, so
 * the app still ships with nothing to compile and nothing to rebuild per Electron
 * version. The script is written to a temporary file once per app run and invoked
 * with -File; it reads one JSON request on stdin and prints one JSON reply, so the
 * TypeScript side never builds a command line out of model-supplied text.
 *
 * Input is synthesised with SendInput, not the older mouse_event/SendKeys pair:
 * SendInput is what Windows itself treats as real input, it batches atomically, and
 * KEYEVENTF_UNICODE lets `type` send any character rather than only what a US
 * keyboard layout can reach.
 */

import { WINDOWS_CAPTURE_BOOTSTRAP } from './windows-capture.js';
import { WINDOWS_APP_IDENTITY_SOURCE, WINDOWS_APPS_SCRIPT } from './windows-apps.js';
import { WINDOWS_KEYS_SOURCE } from './windows-keys.js';
import { BROWSER_PROCESS_PATTERN } from './browser-chords.js';

export const HELPER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Without this the reply is written in the console codepage, and any window title
# with a non-ASCII character comes back as mojibake.
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
# And the same in the other direction, which was missing. Requests are written to this
# process's stdin as UTF-8, but [Console]::In decodes them through the legacy OEM input
# codepage, so every non-ASCII character in a request was corrupted before ConvertFrom-Json
# ever saw it: an em dash (E2 80 94) arrived as three CP437 characters and was then typed
# into the target window exactly as mangled. That hits every textual argument the helper
# takes — type, set_value, UIA queries — not only keystrokes.
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;

public static class Clf {
  // The app's own process. Its windows stay out of every window lookup, as on macOS, where the
  // backend runs inside the app and skips its own process id.
  public static uint OwnPid = 0;
  [StructLayout(LayoutKind.Sequential)]
  struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct INPUT { public uint type; public INPUTUNION u; }

  const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
  // Nonzero when the user has swapped the primary and secondary mouse buttons. See ButtonFlags.
  const int SM_SWAPBUTTON = 23;
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001, KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

  [DllImport("user32.dll", SetLastError = true)]
  static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetWindowTextW(IntPtr h, StringBuilder s, int max);
  [DllImport("user32.dll")] static extern int GetWindowTextLengthW(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr window, StringBuilder value, int count);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, string l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, IntPtr l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr SendMessageTimeoutW(IntPtr h, uint msg, IntPtr w, StringBuilder l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
  const uint BoundedMessageFlags = 0x0001 | 0x0002 | 0x0020; // BLOCK | ABORTIFHUNG | ERRORONEXIT
  const uint BoundedMessageMs = 500;

  static string NativeClass(IntPtr h) {
    var name = new StringBuilder(256);
    return GetClassNameW(h, name, name.Capacity) > 0 ? name.ToString() : "";
  }
  static bool IsTextClass(string cls) {
    return cls.Equals("Edit", StringComparison.OrdinalIgnoreCase) ||
      cls.StartsWith("RichEdit", StringComparison.OrdinalIgnoreCase) ||
      cls.StartsWith("WindowsForms10.EDIT.app.", StringComparison.OrdinalIgnoreCase);
  }
  public static bool IsVerifiedControl(long handle, long window, int process) {
    IntPtr h = new IntPtr(handle), w = new IntPtr(window);
    if (h == w || !IsWindow(h) || !IsWindow(w) || !IsWindowEnabled(h) || GetAncestor(h, 2) != w) return false;
    uint hp, wp;
    return GetWindowThreadProcessId(h, out hp) != 0 && GetWindowThreadProcessId(w, out wp) != 0 && hp == wp && hp == (uint)process;
  }
  public static bool CanVerifyText(IntPtr h) {
    int style;
    return TryReadTextStyle(h, out style);
  }
  static bool TryReadTextStyle(IntPtr h, out int style) {
    style = 0;
    if (!IsWindow(h) || !IsWindowEnabled(h) || !IsTextClass(NativeClass(h))) return false;
    // Only a child edit can pass IsVerifiedControl. A failed GWL_STYLE query
    // returns zero; it must never look like a writable, non-password edit.
    style = GetWindowLong(h, -16);
    return (style & 0x40000000) != 0 && (style & 0x20) == 0; // WS_CHILD, !ES_PASSWORD
  }
  public static string ReadTextAt(IntPtr h) {
    if (!CanVerifyText(h)) return null;
    IntPtr size, copied;
    if (SendMessageTimeoutW(h, 0x000E, IntPtr.Zero, IntPtr.Zero, BoundedMessageFlags, BoundedMessageMs, out size) == IntPtr.Zero) return null;
    long n = size.ToInt64();
    if (n < 0 || n > 65535) return null;
    // A fixed upper bound avoids falsely accepting a prefix if another writer
    // grows the text between the length query and WM_GETTEXT.
    var text = new StringBuilder(65537);
    if (SendMessageTimeoutW(h, 0x000D, (IntPtr)text.Capacity, text, BoundedMessageFlags, BoundedMessageMs, out copied) == IntPtr.Zero) return null;
    return copied.ToInt64() <= 65535 && copied.ToInt64() == text.Length ? text.ToString() : null;
  }
  public static bool DispatchTextAt(IntPtr h, string text) {
    if (!CanVerifyText(h) || IsReadOnlyTextControl(h.ToInt64())) return false;
    IntPtr result;
    return SendMessageTimeoutW(h, 0x000C, IntPtr.Zero, text, BoundedMessageFlags, BoundedMessageMs, out result) != IntPtr.Zero && result != IntPtr.Zero;
  }
  public static int AutoCheckStyle(IntPtr h) {
    string cls = NativeClass(h);
    if (!IsWindow(h) || !IsWindowEnabled(h) || (!cls.Equals("Button", StringComparison.OrdinalIgnoreCase) && !cls.StartsWith("WindowsForms10.BUTTON.app.", StringComparison.OrdinalIgnoreCase))) return -1;
    int style = GetWindowLong(h, -16) & 0xF;
    return style == 3 || style == 6 ? style : -1; // BS_AUTOCHECKBOX / BS_AUTO3STATE only
  }
  public static int ReadCheckAt(IntPtr h) {
    if (AutoCheckStyle(h) < 0) return -1;
    IntPtr state;
    if (SendMessageTimeoutW(h, 0x00F0, IntPtr.Zero, IntPtr.Zero, BoundedMessageFlags, BoundedMessageMs, out state) == IntPtr.Zero) return -1;
    long n = state.ToInt64();
    return n >= 0 && n <= 2 ? (int)n : -1;
  }
  public static bool DispatchCheckAt(IntPtr h) {
    if (AutoCheckStyle(h) < 0) return false;
    IntPtr result;
    return SendMessageTimeoutW(h, 0x00F5, IntPtr.Zero, IntPtr.Zero, BoundedMessageFlags, BoundedMessageMs, out result) != IntPtr.Zero;
  }

  // Legacy controls (for example WinForms hosted without a full UIA provider) can be
  // reachable through Win32 even when UI Automation exposes no ValuePattern for them.
  // The element's own NativeWindowHandle is used (not a screen point), so the message
  // reaches the control regardless of window z-order. WM_SETTEXT is the control's own
  // text channel; it is only used as a fallback after the semantic pattern was tried.
  public static bool SetTextAt(IntPtr h, string text) {
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    return SendMessageW(h, 0x000C, IntPtr.Zero, text) != IntPtr.Zero;
  }

  // Same idea for a legacy button: its Win32 class is "Button", whose own click message
  // (BM_CLICK) runs the real Click handler. Returns false when the handle is not a button,
  // so the caller can fall back to physical input.
  public static bool ClickAt(IntPtr h) {
    if (h == IntPtr.Zero || !IsWindow(h)) return false;
    var sb = new StringBuilder(64);
    GetClassNameW(h, sb, 64);
    // WinForms decorates the native BUTTON class with an application suffix.
    // Match that exact control family only; never retry after dispatch.
    string cls = sb.ToString();
    if (!cls.Equals("Button", StringComparison.OrdinalIgnoreCase) &&
        !cls.StartsWith("WindowsForms10.BUTTON.app.", StringComparison.OrdinalIgnoreCase)) return false;
    SendMessageW(h, 0x00F5, IntPtr.Zero, null);
    return true;
  }

  // Currency proof for a fallback channel: the native handle must still be a live
  // window belonging to the exact top-level window (or its owner chain) the element
  // was resolved from. A recycled or reparented handle fails here instead of
  // receiving BM_CLICK / WM_SETTEXT meant for a different control.
  public static bool BelongsToWindow(long handle, long window) {
    IntPtr h = new IntPtr(handle);
    IntPtr w = new IntPtr(window);
    if (h == IntPtr.Zero || w == IntPtr.Zero || !IsWindow(h) || !IsWindow(w)) return false;
    if (h == w) return true;
    return OwnedBy(h, w);
  }

  // A legacy Edit or RichEdit control with ES_READONLY set may expose no UIA
  // ValuePattern at all, so the ValuePattern.IsReadOnly check never runs for
  // it. The Win32 style bit is the only read-only signal such a control gives,
  // and WM_SETTEXT would happily overwrite text the user is not allowed to edit.
  public static bool IsReadOnlyTextControl(long handle) {
    int style;
    // Re-check immediately before dispatch. Unknown is never writable.
    return !TryReadTextStyle(new IntPtr(handle), out style) || (style & 0x00000800) != 0;
  }

  public struct POINT { public int X, Y; }
  public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  struct GUITHREADINFO {
    public uint cbSize, flags;
    public IntPtr active, focus, capture, menuOwner, moveSize, caret;
    public RECT caretRect;
  }
  delegate bool EnumProc(IntPtr h, IntPtr lp);

  static int VX { get { return GetSystemMetrics(76); } }
  static int VY { get { return GetSystemMetrics(77); } }
  static int VW { get { return GetSystemMetrics(78); } }
  static int VH { get { return GetSystemMetrics(79); } }

  public static void EnsureDpiAware() {
    // WGC/DWM surfaces use physical pixels. Keep Win32 geometry on the same scale,
    // including on monitors whose scaling differs from the primary display.
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new InvalidOperationException("DPI_AWARENESS_FAILED: cannot establish per-monitor physical coordinates");
  }

  static uint SendRaw(INPUT[] inputs) {
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  static Exception Blocked(uint sent, int total) {
    return new Exception("SendInput was blocked (sent " + sent + " of " + total + "). A window running as administrator can refuse synthetic input.");
  }

  static void Send(INPUT[] inputs) {
    uint sent = SendRaw(inputs);
    if (sent != inputs.Length) throw Blocked(sent, inputs.Length);
  }

  static INPUT Mouse(uint flags, int dx, int dy, uint data) {
    INPUT i = new INPUT();
    i.type = INPUT_MOUSE;
    i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data;
    i.u.mi.dwFlags = flags;
    return i;
  }

  // SendInput takes absolute coordinates normalised to 0..65535 across the whole
  // virtual desktop, not pixels, so every monitor layout works with one formula.
  public static void Move(int x, int y) {
    int nx = (int)(((double)(x - VX) * 65535.0) / Math.Max(1, VW - 1));
    int ny = (int)(((double)(y - VY) * 65535.0) / Math.Max(1, VH - 1));
    Send(new INPUT[] { Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny, 0) });
  }

  /**
   * The caller's "left" means the primary button, not the physical one on the left.
   *
   * SendInput's flags name physical buttons, and Windows applies the left-handed swap
   * (SM_SWAPBUTTON) when it turns a physical press into the message an application receives. So
   * on a swapped mouse MOUSEEVENTF_LEFTDOWN arrives as the *secondary* click, and a default click
   * opens a context menu instead of activating what it was aimed at -- issue #76. Inverting the
   * pair here cancels the system's inversion, so a caller asking for "left" always gets whatever
   * that user's Windows treats as primary.
   *
   * Measured on Windows 11 rather than inferred, by injecting into a window the probe owned:
   * with the swap on, sending LEFTDOWN produced WM_RBUTTONDOWN and sending RIGHTDOWN produced
   * WM_LBUTTONDOWN.
   *
   * Read per call rather than cached: it is a checkbox in Mouse properties and can change while
   * the app runs, and a stale answer is the same wrong-button bug with a longer fuse. Only the
   * primary and secondary swap -- middle and the wheel are untouched.
   *
   * (No backticks in this comment: the whole script is a String.raw template literal.)
   */
  static void ButtonFlags(string button, out uint down, out uint up) {
    bool swapped = GetSystemMetrics(SM_SWAPBUTTON) != 0;
    switch (button) {
      case "right":
        down = swapped ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_RIGHTDOWN;
        up = swapped ? MOUSEEVENTF_LEFTUP : MOUSEEVENTF_RIGHTUP;
        break;
      case "middle": case "wheel": down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; break;
      default:
        down = swapped ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
        up = swapped ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
        break;
    }
  }

  public static void Click(int x, int y, string button, int times) {
    ClickCore(x, y, button, times, null);
  }

  // A foreground window may still be covered. An indexed fallback needs the
  // exact observed child HWND, not another control in the same app or popup.
  // Moving can change hover/focus/capture; refuse rather than redirect or retry.
  public static bool ClickElement(int x, int y, string button, int times, long window, int process, IntPtr control) {
    return ClickCore(x, y, button, times, delegate(bool moved) {
      if (control == IntPtr.Zero || window <= 0 || process <= 0 || !InputIsFocused(window) ||
          !IsVerifiedControl(control.ToInt64(), window, process) || !IsWindowVisible(control)) return false;
      GUITHREADINFO gui = new GUITHREADINFO();
      gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
      if (!GetGUIThreadInfo(0, ref gui) || gui.capture != IntPtr.Zero) return false;
      POINT point = new POINT { X = x, Y = y };
      if (moved && (!GetCursorPos(out point) || point.X != x || point.Y != y)) return false;
      return WindowFromPoint(point) == control;
    });
  }

  static bool ClickCore(int x, int y, string button, int times, Func<bool, bool> check) {
    if (times < 1 || times > 3) throw new ArgumentException("BAD_ACTION: click count must be between 1 and 3");
    if (check != null && !check(false)) return false;
    Move(x, y);
    uint down, up;
    ButtonFlags(button, out down, out up);
    List<INPUT> batch = new List<INPUT>();
    for (int n = 0; n < times; n++) {
      batch.Add(Mouse(down, 0, 0, 0));
      batch.Add(Mouse(up, 0, 0, 0));
    }
    if (check != null && !check(true)) return false;
    uint sent = SendRaw(batch.ToArray());
    if (sent != batch.Count) {
      // Only a button-down SendInput actually accepted needs its matching up. Sending
      // an up for a press that never happened is itself stray input to whatever window
      // is under the pointer, so the release is derived from the accepted prefix.
      if (sent % 2 == 1) { try { Send(new INPUT[] { Mouse(up, 0, 0, 0) }); } catch { } }
      throw Blocked(sent, batch.Count);
    }
    return true;
  }

  public static void Scroll(int x, int y, int dx, int dy) {
    Scroll(x, y, dx, dy, false);
  }

  public static void Scroll(int x, int y, int dx, int dy, bool rawWheel) {
    Move(x, y);
    List<INPUT> batch = new List<INPUT>();
    // Positive scroll_y means "scroll down" for the caller; the wheel API is the
    // other way round, hence the negation.
    int unit = rawWheel ? 1 : 120;
    if (dy != 0) batch.Add(Mouse(MOUSEEVENTF_WHEEL, 0, 0, unchecked((uint)(-dy * unit))));
    if (dx != 0) batch.Add(Mouse(MOUSEEVENTF_HWHEEL, 0, 0, unchecked((uint)(dx * unit))));
    if (batch.Count > 0) Send(batch.ToArray());
  }

  public static void Drag(int[] xs, int[] ys, string button) {
    Drag(xs, ys, button, 350);
  }

  public static void Drag(int[] xs, int[] ys, string button, int durationMs) {
    if (xs == null || ys == null || xs.Length != ys.Length || xs.Length < 2 || xs.Length > 64 || durationMs < 50 || durationMs > 2000)
      throw new ArgumentException("BAD_ACTION: drag requires 2-64 points and a 50-2000 ms duration");
    double[] distance = new double[xs.Length];
    for (int i = 1; i < xs.Length; i++) {
      double dx = (double)xs[i] - xs[i - 1], dy = (double)ys[i] - ys[i - 1];
      distance[i] = distance[i - 1] + Math.Sqrt(dx * dx + dy * dy);
    }
    uint down, up;
    ButtonFlags(button, out down, out up);
    Move(xs[0], ys[0]);
    try {
      Send(new INPUT[] { Mouse(down, 0, 0, 0) });
      int steps = Math.Min(256, Math.Max(2, (int)Math.Ceiling(durationMs / 10.0)));
      int segment = 1;
      var clock = System.Diagnostics.Stopwatch.StartNew();
      for (int step = 1; step <= steps; step++) {
        double at = distance[distance.Length - 1] * step / steps;
        while (segment < distance.Length - 1 && distance[segment] < at) segment++;
        double length = distance[segment] - distance[segment - 1];
        double fraction = length <= 0 ? 1 : (at - distance[segment - 1]) / length;
        int x = (int)Math.Round(xs[segment - 1] + (xs[segment] - (double)xs[segment - 1]) * fraction);
        int y = (int)Math.Round(ys[segment - 1] + (ys[segment] - (double)ys[segment - 1]) * fraction);
        Move(x, y);
        int remaining = (int)Math.Ceiling((double)durationMs * step / steps - clock.ElapsedMilliseconds);
        if (remaining > 0) System.Threading.Thread.Sleep(Math.Min(10, remaining));
      }
    } finally {
      Send(new INPUT[] { Mouse(up, 0, 0, 0) });
    }
  }

  static INPUT Key(int encoded, bool up) {
    INPUT i = new INPUT();
    i.type = INPUT_KEYBOARD;
    i.u.ki.wVk = (ushort)(encoded & 0xFFFF);
    bool extended = (encoded & 0x10000) != 0;
    i.u.ki.dwFlags = (up ? KEYEVENTF_KEYUP : 0) | (extended ? KEYEVENTF_EXTENDEDKEY : 0);
    return i;
  }

  static INPUT Unicode(char c, bool up) {
    INPUT i = new INPUT();
    i.type = INPUT_KEYBOARD;
    i.u.ki.wVk = 0;
    i.u.ki.wScan = c;
    i.u.ki.dwFlags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
    return i;
  }

  static IntPtr FocusedNotepadControl(IntPtr window, uint pid) {
    GUITHREADINFO gui = new GUITHREADINFO();
    gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
    if (!GetGUIThreadInfo(0, ref gui) || gui.active != window || gui.focus == IntPtr.Zero ||
        (gui.flags & 0x1e) != 0 || gui.menuOwner != IntPtr.Zero || gui.capture != IntPtr.Zero ||
        !IsWindowEnabled(window) || !IsWindowVisible(window) || IsIconic(window) ||
        !IsWindowVisible(gui.focus) || !IsVerifiedControl(gui.focus.ToInt64(), window.ToInt64(), (int)pid) ||
        GetForegroundWindow() != window)
      throw new InvalidOperationException("FOCUS_FAILED: Notepad no longer has a focused child in the requested window");
    return gui.focus;
  }

  // Modern Notepad can repeat the last character in a burst of Unicode VK_PACKETs.
  // Only its foreground document has this route. Other controls retain keyboard input.
  public static string TypeTargeted(long target, string app, string text) {
    if (target > 0 && app == "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App" && text.Length != 0) {
      if (text.IndexOf('\r') >= 0 || text.IndexOf('\n') >= 0)
        throw new InvalidOperationException("MULTILINE_REQUIRES_PASTE: literal multiline text requires the clipboard paste action");
      if (text.IndexOf('\0') >= 0)
        throw new InvalidOperationException("BAD_ACTION: literal text cannot contain NUL");
      IntPtr window = new IntPtr(target);
      uint pid;
      if (GetWindowThreadProcessId(window, out pid) == 0 || pid == 0 || pid == OwnPid)
        throw new InvalidOperationException("WINDOW_APP_MISMATCH: Notepad window identity is unavailable");
      IntPtr h = FocusedNotepadControl(window, pid);
      string cls = NativeClass(h);
      bool document = cls.Equals("RichEditD2DPT", StringComparison.OrdinalIgnoreCase);
      if (document && IsReadOnlyTextControl(h.ToInt64()))
        throw new InvalidOperationException("UI_VALUE_READONLY: Notepad document is not a writable non-password edit");
      if (cls.Length == 0 || NativeClass(h) != cls || FocusedNotepadControl(window, pid) != h)
        throw new InvalidOperationException("FOCUS_FAILED: Notepad focus changed before typing");
      if (document) {
        // EM_REPLACESEL is a system message (< WM_USER), marshalled by Windows.
        // Insert at the caret/selection with undo enabled. No clipboard, full-document
        // replacement, or retry: a timeout may follow an already applied edit.
        IntPtr ignored;
        if (SendMessageTimeoutW(h, 0x00C2, (IntPtr)1, text, BoundedMessageFlags, BoundedMessageMs, out ignored) == IntPtr.Zero)
          throw new InvalidOperationException("POSTCONDITION_FAILED: Notepad insertion was attempted; observe before any retry");
        return "win32"; // Delivery is not proof of resulting text.
      }
    }
    Type(text);
    return "sendinput";
  }

  /**
   * Types literal text, layout-independently.
   *
   * A character outside the BMP is two UTF-16 code units, and Windows composes it from
   * the high surrogate key going down, the low surrogate going down, then the releases in
   * reverse. Sending down/up per code unit instead delivers two broken half-characters to
   * apps that compose WM_CHAR pairs (emoji and some CJK arrived as garbage boxes).
   */
  public static void Type(string text) {
    if (text.IndexOf('\r') >= 0 || text.IndexOf('\n') >= 0)
      throw new InvalidOperationException("MULTILINE_REQUIRES_PASTE: literal multiline text requires the clipboard paste action");
    List<INPUT> batch = new List<INPUT>();
    for (int i = 0; i < text.Length; i++) {
      char c = text[i];
      if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1])) {
        char low = text[i + 1];
        batch.Add(Unicode(c, false));
        batch.Add(Unicode(low, false));
        batch.Add(Unicode(low, true));
        batch.Add(Unicode(c, true));
        i++;
      } else {
        batch.Add(Unicode(c, false));
        batch.Add(Unicode(c, true));
      }
      // SendInput caps out on very long batches; flush in chunks.
      if (batch.Count >= 200) { SendText(batch); batch.Clear(); }
    }
    if (batch.Count > 0) SendText(batch);
  }

  static void SendText(List<INPUT> batch) {
    uint sent = SendRaw(batch.ToArray());
    if (sent == batch.Count) return;
    // A short injection can split a Unicode packet's down/up pair. Every down in the
    // batch is released; an extra up for a pair that did complete is harmless, a key
    // left held down is not.
    List<INPUT> release = new List<INPUT>();
    foreach (INPUT input in batch) {
      if ((input.u.ki.dwFlags & KEYEVENTF_KEYUP) == 0) release.Add(Unicode((char)input.u.ki.wScan, true));
    }
    try { Send(release.ToArray()); } catch { }
    throw Blocked(sent, batch.Count);
  }

  /**
   * Presses keys together, holds the chord briefly, then releases in reverse.
   * Sending down+up for an entire chord as one zero-delay batch is accepted by
   * SendInput but some Windows apps miss system shortcuts such as ALT+F4. Keeping
   * the modifiers physically down for a few milliseconds makes the sequence match
   * a real keyboard much more closely without making ordinary shortcuts feel slow.
   */
  public static void Press(int[] vks) {
    List<INPUT> down = new List<INPUT>();
    List<INPUT> up = new List<INPUT>();
    for (int i = 0; i < vks.Length; i++) down.Add(Key(vks[i], false));
    for (int i = vks.Length - 1; i >= 0; i--) up.Add(Key(vks[i], true));
    Exception failure = null;
    try {
      Send(down.ToArray());
      System.Threading.Thread.Sleep(35);
    } catch (Exception error) {
      // A blocked press still tries to release: a modifier left physically down would
      // swallow the person's next keystrokes. The release's own failure must not
      // replace the original diagnosis, so the first error wins.
      failure = error;
    }
    try { Send(up.ToArray()); }
    catch (Exception error) { if (failure == null) failure = error; }
    if (failure != null) throw failure;
  }

  public static string Cursor() {
    POINT p; GetCursorPos(out p);
    return p.X + "," + p.Y;
  }

  /** Virtual desktop rect, then the primary monitor's size. */
  public static string Screen() {
    return VX + "," + VY + "," + VW + "," + VH + "," + GetSystemMetrics(0) + "," + GetSystemMetrics(1);
  }

  public static string Rect(long handle) {
    RECT r;
    if (!GetWindowRect(new IntPtr(handle), out r)) throw new Exception("No window with that id is open.");
    return r.Left + "," + r.Top + "," + (r.Right - r.Left) + "," + (r.Bottom - r.Top);
  }

  public static string Window(long handle) {
    IntPtr h = new IntPtr(handle);
    if (!IsWindow(h) || !IsWindowVisible(h)) return "";
    int len = GetWindowTextLengthW(h);
    // An exact handle may name a menu/popup without a title. General listing still
    // filters these; related-window discovery supplies their ownership proof.
    StringBuilder sb = new StringBuilder(len + 1);
    GetWindowTextW(h, sb, sb.Capacity);
    RECT r;
    if (!GetWindowRect(h, out r) || r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0) return "";
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    if (OwnPid != 0 && pid == OwnPid) return ""; // CoS's own windows are not listed or targeted.
    string[] identity = CosWindowsAppIdentity.Read(handle, pid);
    if (identity[0].Length == 0) return ""; // Unknown app identity cannot be targeted by the window API.
    string proc = System.IO.Path.GetFileNameWithoutExtension(identity[1]);
    if (proc.Length == 0) try { using (var process = System.Diagnostics.Process.GetProcessById((int)pid)) proc = process.ProcessName; } catch { }
    uint dpi = GetDpiForWindow(h);
    if (dpi == 0) return "";
    return string.Join(((char)31).ToString(), new string[] {
      h.ToInt64().ToString(), sb.ToString().Replace((char)31, ' '), proc,
      r.Left.ToString(), r.Top.ToString(), (r.Right - r.Left).ToString(), (r.Bottom - r.Top).ToString(),
      IsIconic(h) ? "minimized" : (h == GetForegroundWindow() ? "foreground" : "open"),
      identity[0], pid.ToString(), identity[1], identity[2], dpi.ToString()
    });
  }

  public static List<string> Windows() {
    List<string> found = new List<string>();
    EnumWindows(delegate(IntPtr h, IntPtr lp) {
      if (!IsWindowVisible(h)) return true;
      int len = GetWindowTextLengthW(h);
      if (len == 0) return true;
      // WS_EX_TOOLWINDOW: palettes and other chrome the user never thinks of as
      // a window, which would otherwise bury the real ones.
      if ((GetWindowLong(h, -20) & 0x00000080) != 0) return true;
      string row = Window(h.ToInt64());
      if (row.Length > 0) found.Add(row);
      return true;
    }, IntPtr.Zero);
    return found;
  }

  static bool OwnedBy(IntPtr candidate, IntPtr target) {
    IntPtr root = GetAncestor(candidate, 2); // GA_ROOT: child controls belong to their top-level window.
    if (root != IntPtr.Zero) candidate = root;
    for (int depth = 0; depth < 16 && candidate != IntPtr.Zero; depth++) {
      if (candidate == target) return true;
      candidate = GetWindow(candidate, 4); // GW_OWNER: exact owner chain, never merely same PID.
    }
    return false;
  }

  static bool IsMenu(IntPtr window) {
    StringBuilder name = new StringBuilder(256);
    GetClassNameW(window, name, name.Capacity);
    return name.ToString() == "#32768";
  }

  public static bool IsRelatedWindow(long candidateHandle, long targetHandle) {
    IntPtr candidate = new IntPtr(candidateHandle), target = new IntPtr(targetHandle);
    if (candidate == target || !IsWindow(target) || !IsWindowVisible(candidate) || IsIconic(candidate)) return false;
    if (OwnedBy(candidate, target)) return true;
    if (!IsMenu(candidate)) return false;
    uint targetProcess, candidateProcess;
    uint targetThread = GetWindowThreadProcessId(target, out targetProcess);
    uint candidateThread = GetWindowThreadProcessId(candidate, out candidateProcess);
    GUITHREADINFO gui = new GUITHREADINFO();
    gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
    return candidateThread == targetThread && candidateProcess == targetProcess && GetGUIThreadInfo(targetThread, ref gui) &&
      gui.menuOwner != IntPtr.Zero && OwnedBy(gui.menuOwner, target);
  }

  static IntPtr InputRoot(IntPtr window) {
    bool menu = IsMenu(window);
    if ((GetWindowLong(window, -20) & 0x08000000) == 0 && !menu) return window; // WS_EX_NOACTIVATE
    IntPtr owner = GetWindow(window, 4);
    if (owner == IntPtr.Zero && menu) {
      uint process;
      uint thread = GetWindowThreadProcessId(window, out process);
      GUITHREADINFO gui = new GUITHREADINFO();
      gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
      if (GetGUIThreadInfo(thread, ref gui)) owner = GetAncestor(gui.menuOwner, 2);
    }
    for (int depth = 0; depth < 16 && owner != IntPtr.Zero; depth++) {
      if ((GetWindowLong(owner, -20) & 0x08000000) == 0 && !IsMenu(owner)) break;
      owner = GetWindow(owner, 4);
    }
    return owner != IntPtr.Zero && IsRelatedWindow(window.ToInt64(), owner.ToInt64()) ? owner : IntPtr.Zero;
  }

  public static bool InputIsFocused(long handle) {
    IntPtr window = new IntPtr(handle);
    if (!IsWindowVisible(window) || IsIconic(window)) return false;
    IntPtr root = InputRoot(window);
    return root != IntPtr.Zero && GetForegroundWindow() == root;
  }

  // A live, visible top-level handle. Retrying activation cannot help a dead or hidden
  // one, so the focus poll refuses those at once instead of spending its whole schedule.
  public static bool WindowExists(long handle) {
    IntPtr h = new IntPtr(handle);
    return h != IntPtr.Zero && IsWindow(h) && IsWindowVisible(h);
  }

  public static List<string> RelatedWindows(long handle) {
    IntPtr target = new IntPtr(handle);
    List<string> related = new List<string>();
    if (!IsWindow(target)) return related;
    uint targetProcess;
    uint targetThread = GetWindowThreadProcessId(target, out targetProcess);
    GUITHREADINFO gui = new GUITHREADINFO();
    gui.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
    bool menuOwned = GetGUIThreadInfo(targetThread, ref gui) && gui.menuOwner != IntPtr.Zero && OwnedBy(gui.menuOwner, target);
    EnumWindows(delegate(IntPtr candidate, IntPtr lp) {
      if (candidate == target || !IsWindowVisible(candidate) || IsIconic(candidate)) return true;
      bool owned = OwnedBy(candidate, target);
      if (!owned && menuOwned) {
        uint candidateProcess;
        uint candidateThread = GetWindowThreadProcessId(candidate, out candidateProcess);
        StringBuilder className = new StringBuilder(256);
        GetClassNameW(candidate, className, className.Capacity);
        owned = candidateThread == targetThread && candidateProcess == targetProcess && className.ToString() == "#32768";
      }
      if (!owned) return true;
      string row = Window(candidate.ToInt64());
      if (row.Length > 0) related.Add(row);
      return related.Count < 3;
    }, IntPtr.Zero);
    return related;
  }

  /**
   * Attachment can fail, and Windows still owns permission to activate the target.
   * Only a successful attachment is ours to detach, including when activation throws.
   */
  public static bool Focus(long handle) {
    IntPtr h = InputRoot(new IntPtr(handle));
    if (h == IntPtr.Zero) return false;
    if (!IsWindow(h)) return false;
    if (GetForegroundWindow() == h) return true;
    if (IsIconic(h)) ShowWindow(h, 9);
    uint dummy;
    uint fore = GetWindowThreadProcessId(GetForegroundWindow(), out dummy);
    uint target = GetWindowThreadProcessId(h, out dummy);
    uint self = GetCurrentThreadId();
    var attached = new List<Tuple<uint, uint>>();
    Action<uint, uint> attach = (from, to) => {
      if (from == 0 || to == 0 || from == to) return;
      foreach (var pair in attached)
        if ((pair.Item1 == from && pair.Item2 == to) || (pair.Item1 == to && pair.Item2 == from)) return;
      if (AttachThreadInput(from, to, true)) attached.Add(Tuple.Create(from, to));
    };
    try {
      attach(self, fore);
      attach(self, target);
      attach(fore, target);
      return SetForegroundWindow(h);
    } finally {
      for (int i = attached.Count - 1; i >= 0; i--)
        AttachThreadInput(attached[i].Item1, attached[i].Item2, false);
    }
  }

  public static long ForegroundId() {
    return GetForegroundWindow().ToInt64();
  }

  /**
   * Windows lets a background process take the foreground only right after it sent input. A
   * long-running helper otherwise loses to the window in front, such as this app's own window the
   * person just sent from: a Store app (Calculator, Settings) behind it stayed FOCUS_FAILED
   * (Windows VM, 2026-10-21). A zero-distance relative move is input with no visible effect. A
   * refused SendInput (an elevated window in front) leaves the activation to fail as before.
   */
  public static bool NudgeForeground() {
    try { Send(new INPUT[] { Mouse(MOUSEEVENTF_MOVE, 0, 0, 0) }); return true; } catch { return false; }
  }

  /**
   * Grabs a screen region and saves it as a PNG no wider than maxW.
   *
   * The scaling happens here rather than after the fact because a 4K PNG is slow to
   * write, slow to read back and slow to base64, and nothing downstream ever wants
   * one. Returns the size actually written.
   */
  static string SavePng(Bitmap shot, int maxW, string file) {
    int w = shot.Width, h = shot.Height;
    int outW = w, outH = h;
    if (maxW > 0 && w > maxW) {
      outW = maxW;
      outH = (int)Math.Round((double)h * maxW / w);
      if (outH < 1) outH = 1;
    }
    if (outW == w && outH == h) {
      shot.Save(file, System.Drawing.Imaging.ImageFormat.Png);
    } else {
      using (Bitmap small = new Bitmap(outW, outH))
      using (Graphics gs = Graphics.FromImage(small)) {
        gs.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
        gs.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
        gs.DrawImage(shot, new Rectangle(0, 0, outW, outH));
        small.Save(file, System.Drawing.Imaging.ImageFormat.Png);
      }
    }
    return outW + "," + outH;
  }

  public static string Capture(int x, int y, int w, int h, int maxW, string file) {
    using (Bitmap shot = new Bitmap(w, h))
    using (Graphics g = Graphics.FromImage(shot)) {
      g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
      return SavePng(shot, maxW, file);
    }
  }

}
${WINDOWS_KEYS_SOURCE}
${WINDOWS_APP_IDENTITY_SOURCE}
'@ -ReferencedAssemblies System.Drawing

${WINDOWS_CAPTURE_BOOTSTRAP}

# The app passes its process id so its own windows are never listed or targeted. A helper
# started without it, as in tests, sees every window.
if ($env:COS_APP_PID -match '^[0-9]+$') { [Clf]::OwnPid = [uint32]$env:COS_APP_PID }

# Requests arrive as one JSON object per stdin line. The process stays alive, so the
# expensive Add-Type/C# compilation above happens once instead of on every MCP call.
# Model-supplied text is data parsed by ConvertFrom-Json and is never evaluated as
# PowerShell source.

function Get-WindowRows {
  $rows = @()
  foreach ($line in [Clf]::Windows()) {
    $rows += Convert-WindowRow $line
  }
  return $rows
}

function Convert-WindowRow([string]$line) {
  if ([string]::IsNullOrEmpty($line)) { return $null }
  $f = $line -split ([char]31)
  return @{
    id = [int64]$f[0]; title = $f[1]; process = $f[2]
    x = [int]$f[3]; y = [int]$f[4]; width = [int]$f[5]; height = [int]$f[6]; state = $f[7]
    app = $f[8]; processId = [uint32]$f[9]; processPath = $f[10]; appUserModelId = $f[11]; dpi = [int]$f[12]
  }
}

function Get-WindowRow([int64]$id) {
  return Convert-WindowRow ([Clf]::Window($id))
}

function Get-ScreenRect {
  $s = [Clf]::Screen() -split ','
  return @{
    virtual = @{ x = [int]$s[0]; y = [int]$s[1]; width = [int]$s[2]; height = [int]$s[3] }
    primary = @{ x = 0; y = 0; width = [int]$s[4]; height = [int]$s[5] }
  }
}

function Try-Focus([int64]$id) {
  if ([Clf]::InputIsFocused($id)) { return $true }
  # Confirmation window per activation attempt, in milliseconds. Activation latency grows
  # with the work the target does first (restoring a minimized window, initialising a Store
  # app), so a retry waits longer instead of repeating the same short poll and giving up on
  # the same evidence. The first poll is unchanged, so a window that comes forward at once
  # costs nothing extra, and the schedule stays bounded at about three seconds plus backoff.
  # Initialised here so the function is self-contained; a host may tighten it beforehand.
  if ($null -eq $script:FocusPollMs) { $script:FocusPollMs = @(250, 750, 2000) }
  # A second attempt follows one input nudge: Windows refuses a background helper the
  # foreground until it has sent input (see NudgeForeground).
  # The app logs each note (desktop focus: …) from the reply's focusNotes.
  $nudged = $false
  $total = [Diagnostics.Stopwatch]::StartNew()
  for ($attempt = 0; $attempt -lt $script:FocusPollMs.Count; $attempt++) {
    if ($total.ElapsedMilliseconds -ge 5000) { break }
    if ($attempt -gt 0) {
      $nudged = [Clf]::NudgeForeground()
      # Concurrent CoS cursors can steal the foreground between our activation and the
      # confirmation below; a short bounded backoff lets the other call finish instead of
      # failing the whole action on a transient race.
      Start-Sleep -Milliseconds (40 * $attempt)
    }
    $null = [Clf]::Focus($id)
    # Activation is asynchronous for some windows. Confirm the actual foreground state and
    # stop as soon as it lands, including when SetForegroundWindow returned false. That
    # immediate result does not replace the target's actual foreground postcondition.
    $budget = [int]$script:FocusPollMs[$attempt]
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
      if ([Clf]::InputIsFocused($id)) {
        if ($attempt -gt 0 -and $null -ne $script:FocusNotes) { [void]$script:FocusNotes.Add("window $id came forward only after $attempt retr$(if ($attempt -eq 1) { 'y' } else { 'ies' }) with an input nudge; Windows refused the first activation") }
        return $true
      }
      Start-Sleep -Milliseconds 10
    } while ($timer.ElapsedMilliseconds -lt $budget)
  }
  if ($null -ne $script:FocusNotes) {
    [void]$script:FocusNotes.Add($(if ($nudged) { "window $id stayed behind after a retry with an input nudge" } else { "window $id stayed behind; Windows refused the input nudge (an elevated window may be in front)" }))
  }
  return $false
}

function Assert-Focused([int64]$id) {
  # Retrying cannot make a dead or hidden handle activatable, so refuse before spending the
  # poll schedule on it. Focus would fail anyway; this only saves the wait.
  if (-not [Clf]::WindowExists($id)) {
    throw "FOCUS_FAILED: window $id is not a live visible window. Inspect list_windows before retrying."
  }
  if (-not (Try-Focus $id)) {
    $foreground = [Clf]::ForegroundId()
    throw "FOCUS_FAILED: requested $id but foreground is $foreground after asking Windows to activate it. Inspect list_windows and the target's owned dialogs before retrying."
  }
}

function Ui-RuntimeKey($element) {
  try { return (@($element.GetRuntimeId()) -join '.') } catch { return '' }
}

function Get-UiRoot([int64]$id) {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$id)
  if ($null -eq $root) { throw "UIA_FAILED: no accessible window with id $id" }
  if ($root.Current.ClassName -ne 'Chrome_WidgetWin_1') { return $root }
  $window = Get-WindowRow $id
  if ($null -eq $window) { throw "UIA_FAILED: window $id disappeared during observation" }
  if ($window.process -notmatch '${BROWSER_PROCESS_PATTERN.source}') { return $root }

  # Chromium also exposes legacy renderer HWNDs as direct children. They retain
  # old tabs, plausible bounds and even IsOffscreen=false. BrowserRootView owns
  # the current browser UI, including its address bar and selected document.
  # Select that exact provider before spending the bounded element traversal.
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $walker.GetFirstChild($root)
  $browserRoot = $null
  $visited = 0
  while ($null -ne $child -and $visited -lt 128) {
    $visited += 1
    if ($child.Current.ClassName -eq 'BrowserRootView') {
      if ($null -ne $browserRoot) { throw 'UIA_FAILED: multiple browser UI roots; use the screenshot instead' }
      $browserRoot = $child
    }
    $child = $walker.GetNextSibling($child)
  }
  if ($null -ne $child -or $null -eq $browserRoot) {
    throw 'UIA_FAILED: current browser UI root is unavailable; use the screenshot instead'
  }
  return $browserRoot
}

$script:UiSnapshots = [ordered]@{}
$script:NextUiSnapshotId = 1
# One helper serves every chat, so this cap is shared across a whole swarm: with sixteen,
# thirteen workers taking turns evicted each other's newest snapshot before its owner could
# act on a ref from it (forty STALE_UI_SNAPSHOT refusals on 2026-09-01). A snapshot holds
# element handles, not screenshots, so keeping a few per worker is cheap.
$script:MaxUiSnapshots = 96

function Remember-UiSnapshot([int64]$id, $root, $elements) {
  $snapshotId = $script:NextUiSnapshotId
  $script:NextUiSnapshotId += 1
  $byRuntimeKey = @{}
  foreach ($element in $elements) {
    $key = Ui-RuntimeKey $element
    if ($key -and -not $byRuntimeKey.ContainsKey($key)) { $byRuntimeKey[$key] = $element }
  }
  $snapshotKey = "s$snapshotId"
  $script:UiSnapshots[$snapshotKey] = @{
    window = $id
    rootRuntimeKey = (Ui-RuntimeKey $root)
    elements = $byRuntimeKey
  }
  while ($script:UiSnapshots.Count -gt $script:MaxUiSnapshots) {
    $oldest = @($script:UiSnapshots.Keys)[0]
    $script:UiSnapshots.Remove($oldest)
  }
  return $snapshotId
}

function Resolve-UiElement([int64]$id, [int]$snapshotId, [string]$runtimeKey) {
  $snapshot = $script:UiSnapshots["s$snapshotId"]
  if ($null -eq $snapshot -or [int64]$snapshot.window -ne $id) {
    throw "STALE_UI_SNAPSHOT: UI snapshot $snapshotId is no longer active for window $id. Call observe on the window again and use a ref from that reply."
  }
  $element = $snapshot.elements[$runtimeKey]
  if ($null -eq $element) {
    throw "UI_ELEMENT_GONE: the referenced UI element is not part of snapshot $snapshotId. Use a ref printed by that snapshot, or observe the window again."
  }
  try {
    $root = Get-UiRoot $id
  } catch {
    throw "UIA_FAILED: cannot inspect window $id. $($_.Exception.Message)"
  }
  try {
    if ((Ui-RuntimeKey $root) -ne [string]$snapshot.rootRuntimeKey) {
      throw "STALE_UI_SNAPSHOT: window $id no longer has the UIA root from snapshot $snapshotId. Call observe on the window again and use a ref from that reply."
    }
    # Reading Current is the liveness check. The element object itself is the cached handle;
    # never rescan by RuntimeId, because Microsoft permits RuntimeId reuse over time.
    $null = $element.Current.IsEnabled
    if ((Ui-RuntimeKey $element) -ne $runtimeKey) {
      throw "STALE_UI_REF: the cached element identity changed"
    }
    # A live legacy provider is not proof that its old tab is still displayed.
    # Revalidate membership in the same current UI root before semantic input.
    $parent = $element
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    for ($depth = 0; $depth -le 64 -and $null -ne $parent; $depth++) {
      if ((Ui-RuntimeKey $parent) -eq [string]$snapshot.rootRuntimeKey) { return $element }
      $parent = $walker.GetParent($parent)
    }
    throw 'STALE_UI_REF: the element is no longer in the observed window UI; observe again'
  } catch {
    $message = $_.Exception.Message
    if ($message -match '^[A-Z0-9_]+:') { throw $message }
    throw "UI_ELEMENT_GONE: the referenced UI element is no longer present. Call observe on the window again and use a ref from that reply."
  }
}

$script:UiActionNames = @('invoke','toggle','select','expand','collapse','focus','scroll_up','scroll_down','scroll_left','scroll_right','scroll_into_view')

function Get-UiActions($element, $current) {
  $actions = New-Object 'System.Collections.Generic.List[string]'
  $supported = @($element.GetSupportedPatterns() | ForEach-Object { $_.Id })
  if ($supported -contains [System.Windows.Automation.InvokePattern]::Pattern.Id) { $actions.Add('invoke') }
  if ($supported -contains [System.Windows.Automation.TogglePattern]::Pattern.Id) { $actions.Add('toggle') }
  if ($supported -contains [System.Windows.Automation.SelectionItemPattern]::Pattern.Id) { $actions.Add('select') }
  if ($supported -contains [System.Windows.Automation.ExpandCollapsePattern]::Pattern.Id) {
    $pattern = [System.Windows.Automation.ExpandCollapsePattern]$element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
    if ($pattern.Current.ExpandCollapseState -ne [System.Windows.Automation.ExpandCollapseState]::LeafNode) {
      $actions.Add('expand'); $actions.Add('collapse')
    }
  }
  if ($supported -contains [System.Windows.Automation.ScrollPattern]::Pattern.Id) {
    $pattern = [System.Windows.Automation.ScrollPattern]$element.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
    if ($pattern.Current.VerticallyScrollable) { $actions.Add('scroll_up'); $actions.Add('scroll_down') }
    if ($pattern.Current.HorizontallyScrollable) { $actions.Add('scroll_left'); $actions.Add('scroll_right') }
  }
  if ($supported -contains [System.Windows.Automation.ScrollItemPattern]::Pattern.Id) { $actions.Add('scroll_into_view') }
  if ($current.IsKeyboardFocusable) { $actions.Add('focus') }
  return @($actions.ToArray())
}

function Invoke-UiAction($element, [string]$action) {
  # Explicit semantic actions never degrade to a click at guessed coordinates.
  $patternId = switch ($action) {
    'invoke' { [System.Windows.Automation.InvokePattern]::Pattern }
    'toggle' { [System.Windows.Automation.TogglePattern]::Pattern }
    'select' { [System.Windows.Automation.SelectionItemPattern]::Pattern }
    { $_ -in @('expand','collapse') } { [System.Windows.Automation.ExpandCollapsePattern]::Pattern }
    { $_ -in @('scroll_up','scroll_down','scroll_left','scroll_right') } { [System.Windows.Automation.ScrollPattern]::Pattern }
    'scroll_into_view' { [System.Windows.Automation.ScrollItemPattern]::Pattern }
    'focus' { $null }
    default { throw "BAD_ACTION: unsupported UI element action $action" }
  }
  if ($action -eq 'focus') {
    if (-not $element.Current.IsKeyboardFocusable) { throw 'UI_ACTION_UNSUPPORTED: element is not keyboard focusable' }
    $element.SetFocus()
    return
  }
  $pattern = $null
  if (-not $element.TryGetCurrentPattern($patternId, [ref]$pattern)) {
    throw "UI_ACTION_UNSUPPORTED: element does not currently support $action"
  }
  switch ($action) {
    'invoke' { ([System.Windows.Automation.InvokePattern]$pattern).Invoke() }
    'toggle' { ([System.Windows.Automation.TogglePattern]$pattern).Toggle() }
    'select' { ([System.Windows.Automation.SelectionItemPattern]$pattern).Select() }
    'expand' { ([System.Windows.Automation.ExpandCollapsePattern]$pattern).Expand() }
    'collapse' { ([System.Windows.Automation.ExpandCollapsePattern]$pattern).Collapse() }
    'scroll_into_view' { ([System.Windows.Automation.ScrollItemPattern]$pattern).ScrollIntoView() }
    { $_ -in @('scroll_up','scroll_down','scroll_left','scroll_right') } {
      $scroll = [System.Windows.Automation.ScrollPattern]$pattern
      $horizontal = [System.Windows.Automation.ScrollAmount]::NoAmount
      $vertical = [System.Windows.Automation.ScrollAmount]::NoAmount
      if ($action -in @('scroll_up','scroll_down')) {
        if (-not $scroll.Current.VerticallyScrollable) { throw 'UI_ACTION_UNSUPPORTED: element is not vertically scrollable' }
        $vertical = if ($action -eq 'scroll_up') { [System.Windows.Automation.ScrollAmount]::LargeDecrement } else { [System.Windows.Automation.ScrollAmount]::LargeIncrement }
      } else {
        if (-not $scroll.Current.HorizontallyScrollable) { throw 'UI_ACTION_UNSUPPORTED: element is not horizontally scrollable' }
        $horizontal = if ($action -eq 'scroll_left') { [System.Windows.Automation.ScrollAmount]::LargeDecrement } else { [System.Windows.Automation.ScrollAmount]::LargeIncrement }
      }
      $scroll.Scroll($horizontal, $vertical)
    }
  }
}

function Get-RequestedClickCount($request) {
  $value = if ($request -is [Collections.IDictionary]) { $request['count'] } else { $request.count }
  if ($null -eq $value) { return 1 }
  if ([double]$value -lt 1 -or [double]$value -gt 3 -or [double]$value -ne [int]$value) { throw 'BAD_ACTION: click count must be an integer between 1 and 3' }
  return [int]$value
}

# Observable state of a control, used as the idempotency guard between engines. If the
# primary strategy throws after it already changed one of these, the input is treated as
# delivered and is never repeated on the next engine.
function Get-UiElementFingerprint($element) {
  $parts = @()
  try {
    $p = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $parts += 'toggle=' + [string]([System.Windows.Automation.TogglePattern]$p).Current.ToggleState }
  } catch { }
  try {
    $p = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $parts += 'selected=' + [string]([System.Windows.Automation.SelectionItemPattern]$p).Current.IsSelected }
  } catch { }
  try {
    $p = $null
    if ($element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) { $parts += 'value=' + [string]([System.Windows.Automation.ValuePattern]$p).Current.Value }
  } catch { }
  return ($parts -join ';')
}

function Get-UiErrorMessage($err) {
  try {
    $base = $err.Exception.GetBaseException()
    if ($null -ne $base -and $base.Message) { return [string]$base.Message }
  } catch { }
  return [string]$err
}

# Denial-class failures are never a failover trigger. A read-only value, a window
# whose app or owner no longer matches the observation, a stale or gone element,
# a disabled element, a refused activation, and provider access denials all mean
# the target refused or lost permission for this write; routing the same write
# through WM_SETTEXT, BM_CLICK or SendInput would only bypass that refusal.
# Transient pattern failures (a provider throwing while handing out or running
# a pattern) are not in this class and may still fall over.
function Test-UiDenialError($err) {
  try {
    $base = $err.Exception.GetBaseException()
    # Providers can surface either managed UIA exceptions or their original COM
    # HRESULTs: E_ACCESSDENIED, UIA_E_ELEMENTNOTENABLED, UIA_E_ELEMENTNOTAVAILABLE.
    if ($base -is [System.UnauthorizedAccessException] -or
        $base -is [System.Windows.Automation.ElementNotAvailableException] -or
        $base -is [System.Windows.Automation.ElementNotEnabledException] -or
        $base.HResult -in @(-2147024891, -2147220992, -2147220991)) { return $true }
  } catch { }
  $message = Get-UiErrorMessage $err
  if ($message -match '^(UI_VALUE_READONLY|WINDOW_APP_MISMATCH|RELATED_WINDOW_GONE|STALE_UI_SNAPSHOT|STALE_UI_REF|UI_ELEMENT_GONE|UI_ELEMENT_DISABLED|FOCUS_FAILED|UI_HANDLE_MISMATCH):') { return $true }
  if ($message -match '(?i)read-?only|access denied|E_ACCESSDENIED|unauthori[sz]ed|permission denied|not writable') { return $true }
  return $false
}

function Test-ExactUiValue($actual, [string]$desired) {
  # Do not cast a missing value to the empty string or equate Unicode variants.
  return ($actual -is [string] -and [string]::Equals($actual, $desired, [StringComparison]::Ordinal))
}

function Assert-UiValueWritable($element) {
  # Use the raw method: PowerShell may mask a throwing property getter as null.
  # Never treat an unavailable value, default or coercible 0 as writable.
  $readOnly = $element.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::IsReadOnlyProperty, $true)
  if ($readOnly -isnot [bool]) { throw 'UI_VALUE_UNSUPPORTED: UIA writability could not be confirmed' }
  if ($readOnly) { throw 'UI_VALUE_READONLY: the referenced element is read-only' }
}

function Get-VerifiedToggleState($element) {
  # UIA defaults an unavailable ToggleState to Indeterminate; that is not a
  # transition. Only accept an explicitly reported member of the UIA enum.
  $state = $element.GetCurrentPropertyValue([System.Windows.Automation.TogglePattern]::ToggleStateProperty, $true)
  if ($state -isnot [System.Windows.Automation.ToggleState] -or -not [Enum]::IsDefined([System.Windows.Automation.ToggleState], $state)) {
    throw 'UI_ACTION_UNSUPPORTED: the current toggle state is unavailable'
  }
  return $state
}

function Get-FingerprintPart([string]$fingerprint, [string]$key) {
  if ([string]::IsNullOrEmpty($fingerprint)) { return $null }
  foreach ($part in ($fingerprint -split ';')) {
    $kv = $part -split '=', 2
    if ($kv.Count -eq 2 -and $kv[0] -ceq $key) { return [string]$kv[1] }
  }
  return $null
}

# A fingerprint only authorises repeating a non-idempotent click when it covers
# the state that click was meant to change: toggle state for a toggle, selection
# for a select, and toggle or selection state for an invoke on a stateful control.
# An empty or unavailable fingerprint, or one holding only unrelated parts such
# as a value, proves nothing about whether the primary already delivered.
function Test-FingerprintCovered([string]$before, [string]$after, $keys) {
  foreach ($key in $keys) {
    if ($null -ne (Get-FingerprintPart $before $key) -and $null -ne (Get-FingerprintPart $after $key)) { return $true }
  }
  return $false
}

function Test-FingerprintChanged([string]$before, [string]$after, $keys) {
  foreach ($key in $keys) {
    $beforePart = Get-FingerprintPart $before $key
    $afterPart = Get-FingerprintPart $after $key
    if ($null -ne $beforePart -and $null -ne $afterPart -and $beforePart -cne $afterPart) { return $true }
  }
  return $false
}

# Immediately-before-the-alternative proof for the Win32 channel. The runtime
# identity is rechecked when the provider supplies one, the handle is re-read
# from the element rather than reused from before the primary attempt, and it
# must still belong to the window the element was resolved from. A zero handle
# is returned as zero so the caller can use physical input instead; a handle
# that exists but belongs elsewhere fails closed. No waiting happens here: every
# check is a single synchronous native read, so the existing per-call timeouts
# on the helper request remain the only bound.
function Get-VerifiedNativeHandle($element, [int64]$id, [string]$expectedRuntimeKey, [int]$expectedProcess, [IntPtr]$expectedHandle) {
  $actualKey = Ui-RuntimeKey $element
  if (-not $expectedRuntimeKey -or -not $actualKey -or $actualKey -cne $expectedRuntimeKey) {
    throw 'STALE_UI_REF: the referenced element identity changed before fallback'
  }
  $handle = [IntPtr]::Zero
  try { $handle = [IntPtr]$element.Current.NativeWindowHandle } catch { throw "UI_HANDLE_MISMATCH: cannot read the native handle for window $id before fallback" }
  if ($handle -eq [IntPtr]::Zero) { return [IntPtr]::Zero }
  if ($expectedProcess -le 0 -or $element.Current.ProcessId -ne $expectedProcess -or $handle -ne $expectedHandle -or -not $element.Current.IsEnabled -or -not [Clf]::IsVerifiedControl($handle.ToInt64(), $id, $expectedProcess)) {
    throw "UI_HANDLE_MISMATCH: native handle $handle no longer belongs to window $id"
  }
  return $handle
}

# Re-resolve the exact observed UIA object (including root membership) immediately
# before and after each independent native mutation. Never rescan by name or bounds.
function Get-CurrentFallbackHandle($request, [int]$processId, [IntPtr]$originalHandle) {
  $id = [int64]$request.id
  Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
  $fresh = Resolve-UiElement $id ([int]$request.snapshotId) ([string]$request.runtimeKey)
  return Get-VerifiedNativeHandle $fresh $id ([string]$request.runtimeKey) $processId $originalHandle
}

function Set-VerifiedNativeValue($request, [int]$processId, [IntPtr]$originalHandle, [string]$desired) {
  $h = Get-CurrentFallbackHandle $request $processId $originalHandle
  if ($h -eq [IntPtr]::Zero -or -not [Clf]::CanVerifyText($h)) { throw 'UI_VALUE_UNSUPPORTED: no independently verifiable native edit control' }
  if ([Clf]::IsReadOnlyTextControl($h.ToInt64())) { throw 'UI_VALUE_READONLY: the referenced element is read-only' }
  if ($desired.Length -gt 65535 -or $desired.IndexOf([char]0) -ge 0) { throw 'UI_VALUE_UNSUPPORTED: value cannot be verified on the native text channel' }
  $before = [Clf]::ReadTextAt($h)
  if ($null -eq $before) { throw 'UI_VALUE_UNSUPPORTED: native text could not be observed before dispatch' }
  $h = Get-CurrentFallbackHandle $request $processId $originalHandle
  if ([Clf]::IsReadOnlyTextControl($h.ToInt64())) { throw 'UI_VALUE_READONLY: the referenced element is read-only' }
  try {
    $sent = [Clf]::DispatchTextAt($h, $desired)
    $h = Get-CurrentFallbackHandle $request $processId $originalHandle
    $after = [Clf]::ReadTextAt($h)
    if (-not $sent -or -not (Test-ExactUiValue $after $desired)) { throw 'Native value readback did not confirm dispatch' }
  } catch { throw 'POSTCONDITION_FAILED: native set_value was attempted; delivery is not confirmed. Observe again before any retry.' }
}

function Invoke-VerifiedNativeCheck($request, [int]$processId, [IntPtr]$originalHandle) {
  $h = Get-CurrentFallbackHandle $request $processId $originalHandle
  if ($h -eq [IntPtr]::Zero) { throw 'UI_ACTION_UNSUPPORTED: no independently verifiable native check control' }
  $style = [Clf]::AutoCheckStyle($h)
  $before = [Clf]::ReadCheckAt($h)
  if ($style -lt 0 -or $before -lt 0 -or ($style -eq 3 -and $before -gt 1)) { throw 'UI_ACTION_UNSUPPORTED: native click has no verifiable check-state transition' }
  $expected = if ($style -eq 3) { 1 - $before } else { ($before + 1) % 3 }
  $h = Get-CurrentFallbackHandle $request $processId $originalHandle
  if ([Clf]::AutoCheckStyle($h) -ne $style -or [Clf]::ReadCheckAt($h) -ne $before) { throw 'UI_HANDLE_MISMATCH: native check control changed before dispatch' }
  try {
    $sent = [Clf]::DispatchCheckAt($h)
    $h = Get-CurrentFallbackHandle $request $processId $originalHandle
    if (-not $sent -or [Clf]::AutoCheckStyle($h) -ne $style -or [Clf]::ReadCheckAt($h) -ne $expected) { throw 'Native check-state readback did not confirm dispatch' }
  } catch { throw 'POSTCONDITION_FAILED: native click was attempted; delivery is not confirmed. Observe again before any retry.' }
}

function Act-UiElement($request) {
  $action = [string]$request.action
  if ($action -notin $script:UiActionNames -and $action -notin @('click','set_value')) {
    throw "BAD_ACTION: unsupported UI element action $action"
  }
  $id = [int64]$request.id
  Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
  $element = Resolve-UiElement $id ([int]$request.snapshotId) ([string]$request.runtimeKey)
  if (-not $element.Current.IsEnabled) { throw "UI_ELEMENT_DISABLED: the referenced element is disabled" }
  $originalHandle = [IntPtr]::Zero
  $originalProcess = 0
  try { $originalHandle = [IntPtr]$element.Current.NativeWindowHandle; $originalProcess = [int]$element.Current.ProcessId } catch { }
  $evidence = $null
  if ($action -eq 'set_value') {
    $desired = [string]$request.value
    $pattern = $null
    $hasValue = $false
    $patternError = $null
    try { $hasValue = $element.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$pattern) } catch { $hasValue = $false; $patternError = $_ }
    if (-not $hasValue) {
      # The control exposes no ValuePattern (legacy WinForms/MSAA providers often report
      # only generic panes). The control's own Win32 text channel is the only engine left,
      # and no UIA write was dispatched. A denial-class pattern failure still must not
      # authorise that write: a refusal is a refusal on every engine.
      if ($null -ne $patternError -and (Test-UiDenialError $patternError)) { throw $patternError }
      $evidence = @{ attempted = @(); failed = $null; used = $null; partial = $false }
      if ($null -ne $patternError) { $evidence.attempted += 'uia'; $evidence.failed = 'uia' }
      Set-VerifiedNativeValue $request $originalProcess $originalHandle $desired
      $evidence.attempted += 'win32'; $route = 'win32'; $evidence.used = 'win32'; $evidence.verified = $true
    } else {
      $evidence = @{ attempted = @('uia'); failed = $null; used = $null; partial = $false }
      $dispatched = $false
      # Outside the fallback catch: inability to establish writability is not a failover trigger.
      Assert-UiValueWritable $element
      try {
        $value = [System.Windows.Automation.ValuePattern]$pattern
        Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
        $dispatched = $true
        $value.SetValue($desired)
        if (-not (Test-ExactUiValue $value.Current.Value $desired)) { throw 'POSTCONDITION_FAILED: UIA set_value did not produce the requested value' }
        $route = 'uia'; $evidence.used = 'uia'; $evidence.verified = $true
      } catch {
        $primaryError = $_
        $evidence.failed = 'uia'
        # Denials are not failover triggers. A WINDOW_APP_MISMATCH or
        # RELATED_WINDOW_GONE thrown by the owner assertion inside this try,
        # and provider access denials raised by
        # SetValue itself all surface unchanged; WM_SETTEXT must never bypass them.
        if (Test-UiDenialError $primaryError) { throw $primaryError }
        # Idempotency: the primary may have applied the value before failing. Re-read the
        # control and never send the same value twice when it already landed.
        $current = $null
        try { $current = $value.Current.Value } catch { $current = $null }
        if ($dispatched -and (Test-ExactUiValue $current $desired)) {
          $route = 'uia'; $evidence.used = 'uia'; $evidence.partial = $true; $evidence.verified = $true
        } elseif ($dispatched) {
          throw 'POSTCONDITION_FAILED: UIA set_value was attempted; delivery is not confirmed. Observe again before any retry.'
        } else {
          # Confirm explicit writability again before considering the native path.
          Assert-UiValueWritable $element
          Set-VerifiedNativeValue $request $originalProcess $originalHandle $desired
          $evidence.attempted += 'win32'; $route = 'win32'; $evidence.used = 'win32'; $evidence.verified = $true
        }
      }
    }
  } elseif ($action -eq 'click') {
    $button = if ($request.button) { [string]$request.button } else { 'left' }
    $count = Get-RequestedClickCount $request
    if ($button -notin @('left','right','middle') -or $count -lt 1 -or $count -gt 3) { throw 'BAD_ACTION: unsupported click button or count' }
    $semanticClick = $button -eq 'left' -and $count -eq 1
    $pattern = $null
    $primary = $null
    $primaryKind = $null
    $primaryError = $null
    try {
      if ($semanticClick -and $element.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $primary = { ([System.Windows.Automation.InvokePattern]$pattern).Invoke() }
        $primaryKind = 'invoke'
      } elseif ($semanticClick -and $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) {
        $primary = { ([System.Windows.Automation.TogglePattern]$pattern).Toggle() }
        $primaryKind = 'toggle'
      } elseif ($semanticClick -and $element.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$pattern)) {
        $primary = { ([System.Windows.Automation.SelectionItemPattern]$pattern).Select() }
        $primaryKind = 'select'
      }
    } catch {
      # A provider may throw while merely handing out a pattern. That is a primary-engine
      # failure too, and the next engine still gets a chance, unless the failure is a
      # denial: a refused or no-longer-owned target never becomes a BM_CLICK or a
      # physical click just because the pattern request was refused.
      if (Test-UiDenialError $_) { throw }
      $primaryError = $_
    }
    if ($null -ne $primary -or $null -ne $primaryError) {
      $evidence = @{ attempted = @('uia'); failed = $null; used = $null; partial = $false }
      $dispatched = $false
      if ($null -ne $primary) {
        try {
          Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
          $dispatched = $true
          & $primary
          $route = 'uia'; $evidence.used = 'uia'
        } catch {
          if (Test-UiDenialError $_) { throw }
          $primaryError = $_
        }
      }
      if ($null -ne $primaryError) {
        $evidence.failed = 'uia'
        # A state snapshot cannot exclude a deferred UIA operation or unrelated
        # side effects. Once invocation started there is no safe second dispatch.
        if ($dispatched) { throw 'POSTCONDITION_FAILED: UIA click was attempted; delivery is not confirmed. Observe again before any retry.' }
        Invoke-VerifiedNativeCheck $request $originalProcess $originalHandle
        $evidence.attempted += 'win32'; $route = 'win32'; $evidence.used = 'win32'; $evidence.verified = $true
      }
    } else {
      $evidence = @{ attempted = @(); failed = $null; used = $null; partial = $false }
      # No semantic pattern was available: a verified native checkbox is an
      # independent mechanism. Ordinary physical clicks retain their own route.
      if ($semanticClick -and $originalHandle -ne [IntPtr]::Zero -and [Clf]::AutoCheckStyle($originalHandle) -ge 0) {
        Invoke-VerifiedNativeCheck $request $originalProcess $originalHandle
        $evidence.attempted += 'win32'; $route = 'win32'; $evidence.used = 'win32'; $evidence.verified = $true
      } else {
        if ($originalHandle -eq [IntPtr]::Zero -or $originalHandle.ToInt64() -eq $id -or $originalProcess -le 0) {
          throw 'STALE_UI_REF: indexed physical click requires an independently verifiable child window'
        }
        Assert-Focused $id
        $h = Get-CurrentFallbackHandle $request $originalProcess $originalHandle
        $r = $element.Current.BoundingRectangle
        if ($r.Width -le 0 -or $r.Height -le 0) { throw "UI_ELEMENT_OFFSCREEN: the referenced element has no clickable bounds" }
        Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
        $cx = [int][Math]::Round($r.X + $r.Width / 2); $cy = [int][Math]::Round($r.Y + $r.Height / 2)
        if (-not [Clf]::ClickElement($cx, $cy, $button, $count, $id, $originalProcess, $h)) {
          throw 'FOCUS_FAILED: physical click target obscured or changed; no button was sent. Observe again.'
        }
        $evidence.attempted += 'sendinput'; $route = 'sendinput'; $evidence.used = 'sendinput'
      }
    }
  } elseif ($action -eq 'toggle') {
    # Explicit Toggle has an equivalent, observable native auto-checkbox action.
    # Other secondary actions have no generally equivalent Win32 postcondition.
    $pattern = $null
    $hasToggle = $false
    $patternError = $null
    try { $hasToggle = $element.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern) } catch { $patternError = $_ }
    if (-not $hasToggle) {
      if ($null -ne $patternError -and (Test-UiDenialError $patternError)) { throw $patternError }
      $evidence = @{ attempted = @(); failed = $null; used = $null; partial = $false }
      if ($null -ne $patternError) { $evidence.attempted += 'uia'; $evidence.failed = 'uia' }
      Invoke-VerifiedNativeCheck $request $originalProcess $originalHandle
      $evidence.attempted += 'win32'; $route = 'win32'; $evidence.used = 'win32'; $evidence.verified = $true
    } else {
      $toggle = [System.Windows.Automation.TogglePattern]$pattern
      if ($null -eq $toggle) { throw 'UI_ACTION_UNSUPPORTED: toggle pattern unavailable' }
      $before = Get-VerifiedToggleState $element
      Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
      try {
        $toggle.Toggle()
        $fresh = Resolve-UiElement $id ([int]$request.snapshotId) ([string]$request.runtimeKey)
        $freshPattern = [System.Windows.Automation.TogglePattern]$fresh.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
        if ($null -eq $freshPattern) { throw 'Toggle pattern lost' }
        $after = Get-VerifiedToggleState $fresh
        if ($after -eq $before) { throw 'Toggle state unchanged' }
      } catch { throw 'POSTCONDITION_FAILED: UIA toggle was attempted; delivery is not confirmed. Observe again before any retry.' }
      $route = 'uia'
      $evidence = @{ attempted = @('uia'); failed = $null; used = 'uia'; partial = $false; verified = $true }
    }
  } else {
    Assert-InputOwner $id $request.ownerWindow $request.targetApp $request.ownerApp
    Invoke-UiAction $element $action
    $route = 'uia'
    $evidence = @{ attempted = @('uia'); failed = $null; used = 'uia'; partial = $false }
  }
  return @{ runtimeKey = (Ui-RuntimeKey $element); name = [string]$element.Current.Name; route = $route; failover = $evidence }
}

function Find-UiElements($request) {
  $id = if ($request.id) { [int64]$request.id } else { [Clf]::ForegroundId() }
  try {
    $root = Get-UiRoot $id
  } catch {
    throw "UIA_FAILED: cannot inspect window $id. $($_.Exception.Message)"
  }

  $query = ([string]$request.query).Trim().ToLowerInvariant()
  $role = ([string]$request.role).Trim().ToLowerInvariant()
  $limit = if ($request.maxResults) { [Math]::Min(100, [Math]::Max(1, [int]$request.maxResults)) } else { 30 }
  $visitLimit = if ($request.maxVisited) { [Math]::Min(10000, [Math]::Max($limit, [int]$request.maxVisited)) } else { 3000 }
  $found = @()
  $handles = New-Object 'System.Collections.Generic.List[object]'
  $visited = 0
  $documentText = $null
  $selectedText = $null
  $focusedElement = $null
  $textPattern = $null
  $textPriority = 0
  $browserDocument = $root.Current.ClassName -eq 'BrowserRootView'
  $depthLimited = $false
  try {
    # ControlView avoids the enormous raw Chromium implementation tree. TreeWalker lets the
    # limit bound traversal work as well as output; FindAll(Descendants) materialised the full
    # tree before maxResults could stop it. CacheRequest fetches the projection properties in
    # bulk rather than paying one cross-process provider call for every Current field.
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $cache = New-Object System.Windows.Automation.CacheRequest
    $cache.TreeScope = [System.Windows.Automation.TreeScope]::Element
    $cache.Add([System.Windows.Automation.AutomationElement]::NameProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::IsOffscreenProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::HasKeyboardFocusProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty)
    $cache.Add([System.Windows.Automation.AutomationElement]::IsPasswordProperty)
    $cache.Add([System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty)
    $stack = New-Object System.Collections.Stack
    $element = $walker.GetFirstChild($root, $cache)
    $depth = 1
    while ($null -ne $element -and $found.Count -lt $limit -and $visited -lt $visitLimit) {
      $visited += 1
      try {
        $current = $element.Cached
        $name = [string]$current.Name
        $automationId = [string]$current.AutomationId
        $control = [string]$current.ControlType.ProgrammaticName
        if ($control.StartsWith('ControlType.')) { $control = $control.Substring(12) }
        $matches = (-not $query -or $name.ToLowerInvariant().Contains($query) -or $automationId.ToLowerInvariant().Contains($query))
        $matches = $matches -and (-not $role -or $control.ToLowerInvariant().Contains($role))
        if ($matches) {
          $r = $current.BoundingRectangle
          $hasBounds = $r.Width -gt 0 -and $r.Height -gt 0 -and -not [double]::IsInfinity($r.X) -and -not [double]::IsInfinity($r.Y)
          $availableActions = @()
          try { $availableActions = @(Get-UiActions $element $current) } catch { }
          # UIA Invoke/Toggle/Select/Scroll can work without a drawable rectangle,
          # for example in minimized windows or virtualized lists. Retain their
          # exact semantic identity; zero bounds never authorize a physical click.
          if ($hasBounds -or $availableActions.Count -gt 0) {
            $runtimeKey = Ui-RuntimeKey $element
            $entry = @{
              runtimeKey = $runtimeKey
              name = $name
              role = $control
              automationId = $automationId
              enabled = [bool]$current.IsEnabled
              offscreen = [bool]$current.IsOffscreen
              focused = [bool]$current.HasKeyboardFocus
              depth = $depth
              actions = $availableActions
              bounds = if ($hasBounds) { @{
                x = [int][Math]::Round($r.X); y = [int][Math]::Round($r.Y)
                width = [int][Math]::Round($r.Width); height = [int][Math]::Round($r.Height)
              } } else { @{ x = 0; y = 0; width = 0; height = 0 } }
            }
            try {
              $selected = $element.GetCachedPropertyValue([System.Windows.Automation.SelectionItemPattern]::IsSelectedProperty, $true)
              if ($selected -is [bool]) { $entry.selected = $selected }
            } catch { }
            if ($current.HasKeyboardFocus) { $focusedElement = $runtimeKey }
            $found += $entry
            $handles.Add($element)
            # Select within this traversal, then read just one provider. Browser
            # toolbar editors precede the page and must never become document_text.
            # Native editors remain useful when no Document provider is observed.
            $priority = if (-not $hasBounds -or $current.IsPassword) { 0 }
              elseif ($control -eq 'Document') { 3 }
              elseif ($browserDocument) { 0 }
              elseif ($current.HasKeyboardFocus) { 2 }
              elseif ($control -eq 'Edit') { 1 }
              else { 0 }
            if ($priority -gt $textPriority) {
              try {
                $candidate = $null
                if ($element.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$candidate)) {
                  $textPattern = [System.Windows.Automation.TextPattern]$candidate
                  $textPriority = $priority
                }
              } catch { }
            }
          }
        }
      } catch { }

      $sibling = $null
      try { $sibling = $walker.GetNextSibling($element, $cache) } catch { }
      if ($null -ne $sibling) { $stack.Push(@{ element = $sibling; depth = $depth }) }
      $child = $null
      if ($depth -lt 64) { try { $child = $walker.GetFirstChild($element, $cache) } catch { } } else { $depthLimited = $true }
      if ($null -ne $child) {
        $element = $child
        $depth += 1
      } elseif ($stack.Count -gt 0) {
        $next = $stack.Pop()
        $element = $next.element
        $depth = $next.depth
      } else {
        $element = $null
      }
    }
  } catch {
    throw "UIA_FAILED: $($_.Exception.Message)"
  }
  if ($null -ne $textPattern) {
    try {
      $budget = 8000
      $selection = New-Object System.Text.StringBuilder
      $ranges = @($textPattern.GetSelection())
      foreach ($range in ($ranges | Select-Object -First 4)) {
        $remaining = [Math]::Min(2000 - $selection.Length, $budget)
        if ($remaining -le 0) { break }
        $part = $range.GetText($remaining)
        $null = $selection.Append($part)
        $budget -= $part.Length
      }
      $selectedText = $selection.ToString()
      $documentText = $textPattern.DocumentRange.GetText($budget)
    } catch { }
  }
  $snapshotId = Remember-UiSnapshot $id $root $handles
  return @{
    window = $id
    snapshotId = $snapshotId
    elements = @($found)
    visited = $visited
    truncated = ($null -ne $element -or $stack.Count -gt 0 -or $depthLimited)
    document_text = $documentText
    selected_text = $selectedText
    focused_element = $focusedElement
  }
}

function Capture-Target($request, [Nullable[int64]]$forcedWindow) {
  $screen = Get-ScreenRect
  $id = if ($null -ne $forcedWindow) { [int64]$forcedWindow } elseif ($request.id) { [int64]$request.id } else { $null }
  $mode = 'screen'
  $focused = $null
  $windowGeometry = $null
  if ($request.region) {
    $x = [int]$request.region.x; $y = [int]$request.region.y
    $w = [int]$request.region.width; $h = [int]$request.region.height
  } elseif ($null -ne $id) {
    try { $r = [Clf]::Rect([int64]$id) -split ',' } catch {
      throw "WINDOW_NOT_FOUND: window $id is no longer open, so there is nothing to capture. Call list_windows for the current windows."
    }
    $x = [int]$r[0]; $y = [int]$r[1]; $w = [int]$r[2]; $h = [int]$r[3]
    $windowGeometry = @{ x = $x; y = $y; width = $w; height = $h }
    $focused = ([Clf]::ForegroundId() -eq [int64]$id)
  } elseif ($request.full) {
    $x = [int]$screen.virtual.x; $y = [int]$screen.virtual.y
    $w = [int]$screen.virtual.width; $h = [int]$screen.virtual.height
  } else {
    $x = 0; $y = 0; $w = [int]$screen.primary.width; $h = [int]$screen.primary.height
  }
  if ($w -le 0 -or $h -le 0) { throw "CAPTURE_FAILED: target has no drawable area" }
  $maxW = if ($request.maxWidth) { [int]$request.maxWidth } else { 0 }
  $out = $null
  # Capture the named window's compositor surface, never pixels of an occluding window.
  # DWM excludes invisible resize borders, so preserve outer geometry separately.
  if ($null -ne $id -and $request.file) {
    if ($request.ownerWindow -and -not [Clf]::IsRelatedWindow([int64]$id, [int64]$request.ownerWindow)) {
      throw 'RELATED_WINDOW_GONE: popup no longer belongs to the observed window'
    }
    Initialize-WindowsCapture
    try {
      $direct = [CosWindowsCapture]::Capture([int64]$id, $maxW, [string]$request.file) -split ','
    } catch {
      # PowerShell wraps C# exceptions in invocation text; retain the native error
      # code so callers distinguish stale geometry from a transport/helper failure.
      throw $_.Exception.GetBaseException().Message
    }
    $after = [Clf]::Rect([int64]$id) -split ','
    if ([int]$after[0] -ne $windowGeometry.x -or [int]$after[1] -ne $windowGeometry.y -or
        [int]$after[2] -ne $windowGeometry.width -or [int]$after[3] -ne $windowGeometry.height) {
      throw 'STALE_FRAME: window geometry changed during capture'
    }
    if ($request.ownerWindow -and -not [Clf]::IsRelatedWindow([int64]$id, [int64]$request.ownerWindow)) {
      throw 'RELATED_WINDOW_GONE: popup ownership changed during capture'
    }
    $x = [int]$direct[0]; $y = [int]$direct[1]; $w = [int]$direct[2]; $h = [int]$direct[3]
    $out = @($direct[4], $direct[5])
    $mode = 'window'
  }
  if ($null -eq $out) {
    $out = [Clf]::Capture($x, $y, $w, $h, $maxW, [string]$request.file) -split ','
  }
  return @{
    region = @{ x = $x; y = $y; width = $w; height = $h }
    image = @{ width = [int]$out[0]; height = [int]$out[1] }
    screen = $screen.virtual
    focused = $focused
    captureMode = $mode
    windowGeometry = $windowGeometry
  }
}

function Assert-InputOwner([int64]$target, $owner, $targetApp, $ownerApp) {
  if ($targetApp) {
    $targetRow = Get-WindowRow $target
    if ($null -eq $targetRow -or $targetRow.app -cne [string]$targetApp) {
      throw 'WINDOW_APP_MISMATCH: input target no longer belongs to the observed application'
    }
  }
  if ($ownerApp) {
    $ownerRow = if ($owner) { Get-WindowRow ([int64]$owner) } else { $null }
    if ($null -eq $ownerRow -or $ownerRow.app -cne [string]$ownerApp) {
      throw 'WINDOW_APP_MISMATCH: input owner no longer belongs to the observed application'
    }
  }
  if ($owner -and ($target -le 0 -or ($target -ne [int64]$owner -and -not [Clf]::IsRelatedWindow($target, [int64]$owner)))) {
    throw 'RELATED_WINDOW_GONE: input target no longer belongs to the observed window'
  }
}

function Assert-CoordinateFrame($frame) {
  $region = $frame.region
  if ($frame.window) {
    $id = [int64]$frame.window
    Assert-InputOwner $id $frame.ownerWindow $frame.targetApp $frame.ownerApp
    $geometry = if ($frame.windowGeometry) { $frame.windowGeometry } else { $region }
    $row = Get-WindowRow $id
    if ($null -eq $row -or $row.state -eq 'minimized') {
      throw "STALE_FRAME: target window $id is no longer drawable"
    }
    if ($row.x -ne [int]$geometry.x -or $row.y -ne [int]$geometry.y -or $row.width -ne [int]$geometry.width -or $row.height -ne [int]$geometry.height) {
      throw "STALE_FRAME: target window $id moved or resized after frame $($frame.id)"
    }
    # A background snapshot is safe to observe, but physical coordinates must land on that
    # exact window rather than on an overlay. Focus only here, on the mutating path.
    Assert-Focused $id
    Assert-InputOwner $id $frame.ownerWindow $frame.targetApp $frame.ownerApp
    $after = Get-WindowRow $id
    if ($null -eq $after -or $after.x -ne [int]$geometry.x -or $after.y -ne [int]$geometry.y -or $after.width -ne [int]$geometry.width -or $after.height -ne [int]$geometry.height) {
      throw "STALE_FRAME: target window $id changed geometry while it was activated"
    }
    return
  }
  $screen = Get-ScreenRect
  $right = [int]$region.x + [int]$region.width
  $bottom = [int]$region.y + [int]$region.height
  if ([int]$region.x -lt [int]$screen.virtual.x -or [int]$region.y -lt [int]$screen.virtual.y -or
      $right -gt ([int]$screen.virtual.x + [int]$screen.virtual.width) -or
      $bottom -gt ([int]$screen.virtual.y + [int]$screen.virtual.height)) {
    throw "STALE_FRAME: desktop geometry changed after frame $($frame.id)"
  }
}

${WINDOWS_APPS_SCRIPT}

function Handle-Request($request) {
  [Clf]::EnsureDpiAware()
  $result = @{ ok = $true }
  switch ($request.op) {
    'warm' {
      # Touch both Win32 and UIA without reading pixels or changing focus. Connector startup
      # can pay Add-Type and provider initialization before the first model-facing action.
      $null = [Clf]::ForegroundId()
      $null = [System.Windows.Automation.AutomationElement]::RootElement.Current.ProcessId
      $result.ready = $true
    }
    'cursor' {
      $cursor = [Clf]::Cursor() -split ','
      $result.cursor = @{ x = [int]$cursor[0]; y = [int]$cursor[1] }
      $result.foreground = [Clf]::ForegroundId()
    }
    'windows' {
      $screen = Get-ScreenRect
      $result.windows = @(Get-WindowRows)
      $result.screen = $screen.virtual
    }
    'apps' {
      $apps = Get-WindowsApps $request
      foreach ($key in $apps.Keys) { $result[$key] = $apps[$key] }
    }
    'active' {
      $screen = Get-ScreenRect
      $foreground = [Clf]::ForegroundId()
      $result.window = Get-WindowRow $foreground
      $result.screen = $screen.virtual
    }
    'find_ui' {
      $ui = Find-UiElements $request
      $result.window = $ui.window
      $result.snapshotId = $ui.snapshotId
      $result.elements = @($ui.elements)
      $result.visited = $ui.visited
      $result.truncated = $ui.truncated
      $result.document_text = $ui.document_text
      $result.selected_text = $ui.selected_text
      $result.focused_element = $ui.focused_element
    }
    'act_ui' {
      $ui = Act-UiElement $request
      $result.runtimeKey = $ui.runtimeKey
      $result.name = $ui.name
      $result.route = $ui.route
      $result.failover = $ui.failover
    }
    'capture' {
      $capture = Capture-Target $request $null
      foreach ($key in $capture.Keys) { $result[$key] = $capture[$key] }
    }
    'snapshot' {
      $id = if ($request.id) { [int64]$request.id } else { [Clf]::ForegroundId() }
      $window = Get-WindowRow $id
      if ($null -eq $window) { throw "WINDOW_NOT_FOUND: no matching visible window is available" }
      $result.window = $window
      if ($request.includeRelated) {
        $result.relatedWindows = @([Clf]::RelatedWindows($id) | ForEach-Object { Convert-WindowRow $_ })
      }
      if ($request.includeScreenshot) {
        try {
          $capture = Capture-Target $request ([Nullable[int64]]$id)
          foreach ($key in $capture.Keys) { $result[$key] = $capture[$key] }
        } catch {
          $message = $_.Exception.GetBaseException().Message
          # A missing compositor surface does not invalidate this window's UIA provider.
          # Keep both channels in this transaction; never restore/focus the user's window.
          # Geometry, identity and screenshot-only failures still require a fresh observation.
          if (-not $request.includeUi -or $message -notmatch '^CAPTURE_FAILED:') { throw }
          $result.screenshotUnavailable = @{ code = 'CAPTURE_FAILED'; message = $message.Substring(0, [Math]::Min(500, $message.Length)) }
        }
      }
      if ($request.includeUi) {
        $uiRequest = @{
          id = $id
          query = if ($request.query) { $request.query } else { '' }
          role = if ($request.role) { $request.role } else { '' }
          maxResults = $request.maxResults
          maxVisited = $request.maxVisited
        }
        try {
          $ui = Find-UiElements $uiRequest
          $result.snapshotId = $ui.snapshotId
          $result.elements = @($ui.elements)
          $result.visited = $ui.visited
          $result.truncated = $ui.truncated
          $result.document_text = $ui.document_text
          $result.selected_text = $ui.selected_text
          $result.focused_element = $ui.focused_element
        } catch {
          # Accessibility is optional observation metadata. Preserve successful pixels
          # when an application provider cannot expose its controls.
          $result.uiUnavailable = @{ code = 'UIA_FAILED'; message = $_.Exception.Message }
          $result.elements = @()
        }
      }
      if ($result.screenshotUnavailable -and $result.uiUnavailable) {
        throw ($result.screenshotUnavailable.message + '; UIA_FAILED: ' + $result.uiUnavailable.message)
      }
    }
    'focus' {
      $id = [int64]$request.id
      # A closed or hidden window cannot be activated; answer at once instead of polling.
      if ([Clf]::WindowExists($id)) {
        $result.focused = (Try-Focus $id)
      } else {
        if ($null -ne $script:FocusNotes) { [void]$script:FocusNotes.Add("window $id is not a live visible window; nothing to activate") }
        $result.focused = $false
      }
      $result.foreground = [Clf]::ForegroundId()
    }
    'act' {
      # Resolve every key before focus, pointer or text effects. A typo in a later chord
      # must not leave the earlier half of a deterministic-invalid batch applied.
      $keyTarget = if ($request.targetWindow) { [int64]$request.targetWindow } else { [Clf]::ForegroundId() }
      foreach ($action in $request.actions) {
        if ($action.type -eq 'focus') { $keyTarget = [int64]$action.window }
        if ($action.type -eq 'keypress') {
          try { $resolved = [CosWindowsKeys]::Resolve([string[]]$action.keys, $keyTarget) }
          catch { throw $_.Exception.GetBaseException().Message }
          $action | Add-Member -NotePropertyName resolvedKeys -NotePropertyValue $resolved -Force
        }
        if ($action.type -eq 'type' -and [string]$action.text -match '[\r\n]') {
          throw 'MULTILINE_REQUIRES_PASTE: literal multiline text requires the clipboard paste action'
        }
        if ($action.type -eq 'type' -and ([string]$action.text).IndexOf([char]0) -ge 0) {
          throw 'BAD_ACTION: literal text cannot contain NUL'
        }
        if ($action.type -eq 'ui_action' -and [string]$action.action -notin $script:UiActionNames) {
          throw "BAD_ACTION: unsupported UI element action $($action.action)"
        }
        if ($action.type -in @('click','click_ui')) { $null = Get-RequestedClickCount $action }
        if ($action.type -eq 'drag' -and $null -ne $action.durationMs -and
            ([double]$action.durationMs -lt 50 -or [double]$action.durationMs -gt 2000 -or [double]$action.durationMs -ne [int]$action.durationMs)) {
          throw 'BAD_ACTION: drag duration must be an integer between 50 and 2000 milliseconds'
        }
      }
      $routes = @()
      $failovers = @()
      $launches = @()
      $completed = 0
      for ($index = 0; $index -lt $request.actions.Count; $index++) {
        $a = $request.actions[$index]
        $actionFailover = $null
        try {
          $actionTarget = if ($a.type -in @('click_ui','set_value_ui','ui_action','focus')) { [int64]$a.window } elseif ($request.targetWindow) { [int64]$request.targetWindow } elseif ($request.frame.window) { [int64]$request.frame.window } else { 0 }
          Assert-InputOwner $actionTarget $request.ownerWindow $request.targetApp $request.ownerApp
          if ($request.targetWindow -and $a.type -in @('move','click','double_click','scroll','drag','type','keypress')) {
            Assert-Focused ([int64]$request.targetWindow)
            Assert-InputOwner $actionTarget $request.ownerWindow $request.targetApp $request.ownerApp
          }
          # Earlier actions may have changed focus or moved the target. Revalidate at
          # each physical action, including actions after a semantic UI invocation.
          if ($a.type -in @('move','click','double_click','scroll','drag') -and $request.frame) {
            Assert-CoordinateFrame $request.frame
          }
          Assert-InputOwner $actionTarget $request.ownerWindow $request.targetApp $request.ownerApp
          switch ($a.type) {
            'click_ui' {
              $ui = Act-UiElement @{ id = $a.window; snapshotId = $a.snapshotId; runtimeKey = $a.runtimeKey; action = 'click'; button = $a.button; count = (Get-RequestedClickCount $a); ownerWindow = $request.ownerWindow; targetApp = $request.targetApp; ownerApp = $request.ownerApp }
              $routes += $ui.route; $actionFailover = $ui.failover
            }
            'set_value_ui' {
              $ui = Act-UiElement @{ id = $a.window; snapshotId = $a.snapshotId; runtimeKey = $a.runtimeKey; action = 'set_value'; value = $a.value; ownerWindow = $request.ownerWindow; targetApp = $request.targetApp; ownerApp = $request.ownerApp }
              $routes += $ui.route; $actionFailover = $ui.failover
            }
            'ui_action' {
              $ui = Act-UiElement @{ id = $a.window; snapshotId = $a.snapshotId; runtimeKey = $a.runtimeKey; action = $a.action; ownerWindow = $request.ownerWindow; targetApp = $request.targetApp; ownerApp = $request.ownerApp }
              $routes += $ui.route; $actionFailover = $ui.failover
            }
            'launch_app' {
              $launches += Launch-WindowsApp @{ app = $a.app }
              $routes += 'shell'
            }
            'move'         { [Clf]::Move([int]$a.x, [int]$a.y); $routes += 'sendinput' }
            'click'        { [Clf]::Click([int]$a.x, [int]$a.y, $a.button, (Get-RequestedClickCount $a)); $routes += 'sendinput' }
            'double_click' { [Clf]::Click([int]$a.x, [int]$a.y, $a.button, 2); $routes += 'sendinput' }
            'scroll'       { [Clf]::Scroll([int]$a.x, [int]$a.y, [int]$a.scroll_x, [int]$a.scroll_y, [bool]$a.rawWheel); $routes += 'sendinput' }
            'drag'         { $duration = if ($null -ne $a.durationMs) { [int]$a.durationMs } else { 350 }; [Clf]::Drag([int[]]$a.xs, [int[]]$a.ys, $a.button, $duration); $routes += 'sendinput' }
            'type'         {
              try { $routes += [Clf]::TypeTargeted([int64]$request.targetWindow, [string]$request.targetApp, [string]$a.text) }
              catch { throw $_.Exception.GetBaseException().Message }
            }
            'keypress'     { [Clf]::Press([int[]]$a.resolvedKeys); $routes += 'sendinput' }
            'focus'        { Assert-Focused ([int64]$a.window); Assert-InputOwner ([int64]$a.window) $request.ownerWindow $request.targetApp $request.ownerApp; $routes += 'focus' }
            default        { throw "BAD_ACTION: Unknown action: $($a.type)" }
          }
          $completed += 1
          $failovers += $actionFailover
        } catch {
          $message = $_.Exception.Message
          $code = 'HELPER_ERROR'
          if ($message -match '^([A-Z0-9_]+):\s*(.+)') {
            $code = $Matches[1]
            $message = $Matches[2]
          }
          return @{
            ok = $false
            error_code = $code
            message = $message
            completed_count = $completed
            failed_index = $index
            routes = @($routes)
            launches = @($launches)
          }
        }
      }
      $cursor = [Clf]::Cursor() -split ','
      $result.cursor = @{ x = [int]$cursor[0]; y = [int]$cursor[1] }
      $result.foreground = [Clf]::ForegroundId()
      $result.completed_count = $completed
      $result.routes = @($routes)
      $result.failovers = @($failovers)
      $result.launches = @($launches)
    }
    default { throw "BAD_REQUEST: Unknown op: $($request.op)" }
  }
  return $result
}

$script:FocusNotes = New-Object 'System.Collections.Generic.List[string]'
while (($line = [Console]::In.ReadLine()) -ne $null) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $script:FocusNotes.Clear()
  try {
    $request = $line | ConvertFrom-Json
    $reply = Handle-Request $request
  } catch {
    $message = $_.Exception.Message
    $code = 'HELPER_ERROR'
    if ($message -match '^([A-Z0-9_]+):\s*(.+)') {
      $code = $Matches[1]
      $message = $Matches[2]
    }
    $reply = @{ ok = $false; error_code = $code; message = $message }
  }
  if ($script:FocusNotes.Count -gt 0 -and $reply -is [hashtable]) { $reply.focusNotes = @($script:FocusNotes) }
  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Depth 8 -Compress))
  [Console]::Out.Flush()
}
`;
