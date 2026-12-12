// Real (OS-level) mouse and keyboard input for the Vulpine.
// host/bridge.js compiles this with the csc.exe that ships with Windows and runs
// it on demand. Events sent with SendInput reach Firefox like the user's own,
// so pages see isTrusted=true and real user activation.
//
// One command per stdin line, one reply per stdout line ("ok ..." or "err ...").
//   click <token> <x> <y> <button> <count> <mods>   x,y in physical screen px; button left|right|middle; mods e.g. ctrl+shift or -
//   keys <token> <steps>                            steps: comma-separated d<vk> (down), u<vk> (up), c<code> (unicode char)
// <token> is a unique string the add-on put in the title of Claude's Firefox
// window (windows.update titlePreface), so the helper acts on that window only.
// Before acting it brings that window to the front; afterwards it puts the
// cursor back and returns focus to the window the user was in.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class Input {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  delegate bool EnumProc(IntPtr h, IntPtr l);

  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("user32.dll")] static extern uint GetDoubleClickTime();
  [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr d);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize, dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO i);

  // The user keeps working while Claude browses: real input is only sent once
  // the mouse and keyboard have been idle for IDLE_MS (waiting up to WAIT_MS).
  const int IDLE_MS = 2000, WAIT_MS = 4000;
  static int IdleMs() {
    var i = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
    if (!GetLastInputInfo(ref i)) return int.MaxValue;
    return unchecked(Environment.TickCount - (int)i.dwTime);
  }
  static void WaitForIdle() {
    for (int waited = 0; IdleMs() < IDLE_MS; waited += 100) {
      if (waited >= WAIT_MS) throw new Exception("the user is using the mouse or keyboard right now, so no real input was sent (it would interrupt them). Try again later, or do it another way.");
      Thread.Sleep(100);
    }
  }

  const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  const uint KEYUP = 2, UNICODE = 4;
  const uint GA_ROOT = 2;

  static void Main() {
    // Physical pixels everywhere, whatever the display scaling.
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { SetProcessDPIAware(); }
    Console.OutputEncoding = new UTF8Encoding(false);
    string line;
    while ((line = Console.ReadLine()) != null) {
      string reply;
      try { reply = "ok " + Run(line.Trim().Split(' ')); }
      catch (Exception e) { reply = "err " + e.Message.Replace("\r", " ").Replace("\n", " "); }
      Console.WriteLine(reply);
      Console.Out.Flush();
    }
  }

  static string Run(string[] a) {
    if (a[0] == "ping") return "pong";
    if (a.Length < 3) throw new Exception("bad command");
    IntPtr desk = OpenInputDesktop(0, false, 0x0100);
    if (desk == IntPtr.Zero) throw new Exception("the screen is locked or a secure desktop (UAC prompt) is showing, so no real input can be sent.");
    CloseDesktop(desk);
    IntPtr win = FindWindow(a[1]);
    WaitForIdle();
    IntPtr prev = GetForegroundWindow();
    POINT cursor; GetCursorPos(out cursor);
    home = cursor;
    try {
      Activate(win);
      if (a[0] == "click") return Click(win, a);
      if (a[0] == "keys") return Keys(win, a[2]);
      throw new Exception("unknown command " + a[0]);
    } finally {
      // Put things back only where Claude left them: if the user took the mouse
      // or switched windows meanwhile, leave their cursor and focus alone.
      POINT now; GetCursorPos(out now);
      if (placed && now.X == placedAt.X && now.Y == placedAt.Y) SetCursorPos(cursor.X, cursor.Y);
      placed = false;
      if (GetForegroundWindow() == win && prev != IntPtr.Zero && prev != win && IsWindow(prev)) Activate(prev, false);
    }
  }

  static IntPtr FindWindow(string token) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      if (sb.ToString().Contains(token)) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) throw new Exception("could not find Claude's Firefox window on screen.");
    return found;
  }

  // SetForegroundWindow alone is refused for background processes; attaching to
  // the foreground window's input queue is the documented way around that.
  static void Activate(IntPtr h, bool must = true) {
    if (IsIconic(h)) ShowWindow(h, 9); // SW_RESTORE
    for (int i = 0; i < 3 && GetForegroundWindow() != h; i++) {
      uint fg = GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero), me = GetCurrentThreadId();
      bool att = fg != 0 && fg != me && AttachThreadInput(me, fg, true);
      BringWindowToTop(h);
      SetForegroundWindow(h);
      if (att) AttachThreadInput(me, fg, false);
      for (int w = 0; w < 10 && GetForegroundWindow() != h; w++) Thread.Sleep(20);
    }
    if (must && GetForegroundWindow() != h) throw new Exception("Windows did not let Claude's Firefox window come to the front.");
    if (must) Thread.Sleep(60); // let Firefox process the activation before input arrives
  }

  static POINT home; // where the cursor was before; for keys it must stay there
  static POINT placedAt; static bool placed; // where a click put the cursor

  static void EnsureFront(IntPtr win) {
    if (GetForegroundWindow() != win) throw new Exception("another window took the focus (the user?); stopped so no input goes to it.");
  }
  // The user grabbed the mouse mid-action: stop at once.
  static void EnsureCursor(int x, int y) {
    POINT p; GetCursorPos(out p);
    if (p.X != x || p.Y != y) throw new Exception("the user moved the mouse; stopped so as not to fight them.");
  }

  static string Click(IntPtr win, string[] a) {
    int x = int.Parse(a[2]), y = int.Parse(a[3]);
    string button = a[4];
    int count = Math.Max(1, Math.Min(3, int.Parse(a[5])));
    var mods = Mods(a.Length > 6 ? a[6] : "-");
    RECT r; GetWindowRect(win, out r);
    if (x < r.L || x >= r.R || y < r.T || y >= r.B) throw new Exception("the point (" + x + ", " + y + ") is outside Claude's Firefox window.");
    POINT p; p.X = x; p.Y = y;
    if (GetAncestor(WindowFromPoint(p), GA_ROOT) != win) throw new Exception("another window covers that spot of Claude's Firefox window.");
    uint down = button == "right" ? 0x0008u : button == "middle" ? 0x0020u : 0x0002u;
    uint up = down << 1;
    SetCursorPos(x, y);
    placedAt = p; placed = true;
    Thread.Sleep(30); // the page sees the pointer arrive (mouseover/hover) first
    EnsureFront(win);
    EnsureCursor(x, y);
    foreach (var vk in mods) Key(vk, false);
    try {
      for (int i = 0; i < count; i++) {
        EnsureCursor(x, y);
        Mouse(down); Thread.Sleep(15); Mouse(up);
        if (i + 1 < count) Thread.Sleep((int)Math.Min(80, GetDoubleClickTime() / 4));
      }
    } finally {
      for (int i = mods.Count - 1; i >= 0; i--) Key(mods[i], true);
    }
    Thread.Sleep(30);
    return "clicked";
  }

  static string Keys(IntPtr win, string steps) {
    int n = 0;
    var held = new List<ushort>();
    try {
      foreach (var s in steps.Split(',')) {
        if (s.Length < 2) continue;
        EnsureFront(win);
        EnsureCursor(home.X, home.Y);
        int v = Convert.ToInt32(s.Substring(1), 16);
        if (s[0] == 'd') { Key((ushort)v, false); held.Add((ushort)v); }
        else if (s[0] == 'u') { Key((ushort)v, true); held.Remove((ushort)v); }
        else if (s[0] == 'c') { Char((ushort)v); n++; }
        Thread.Sleep(8);
      }
    } finally {
      for (int i = held.Count - 1; i >= 0; i--) Key(held[i], true); // never leave a key stuck down
    }
    return "keys sent";
  }

  static List<ushort> Mods(string s) {
    var l = new List<ushort>();
    if (s.Contains("ctrl")) l.Add(0x11);
    if (s.Contains("shift")) l.Add(0x10);
    if (s.Contains("alt")) l.Add(0x12);
    if (s.Contains("meta")) l.Add(0x5B);
    return l;
  }

  static void Send(INPUT i) {
    if (SendInput(1, new[] { i }, Marshal.SizeOf(typeof(INPUT))) != 1) throw new Exception("Windows refused the input (SendInput failed).");
  }
  static void Mouse(uint flags) {
    var i = new INPUT { type = INPUT_MOUSE };
    i.u.mi.flags = flags;
    Send(i);
  }
  static void Key(ushort vk, bool up) {
    var i = new INPUT { type = INPUT_KEYBOARD };
    i.u.ki.vk = vk;
    // Arrow keys, Home/End, PageUp/Down, Insert/Delete need the extended flag.
    bool ext = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B;
    i.u.ki.flags = (up ? KEYUP : 0) | (ext ? 1u : 0);
    Send(i);
  }
  static void Char(ushort code) {
    var i = new INPUT { type = INPUT_KEYBOARD };
    i.u.ki.scan = code; i.u.ki.flags = UNICODE;
    Send(i);
    i.u.ki.flags = UNICODE | KEYUP;
    Send(i);
  }
}
