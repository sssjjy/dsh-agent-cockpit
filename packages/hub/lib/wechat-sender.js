import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * 归一化微信聊天标题与目标联系人名称：
 * 去除空格、群人数后缀如 (12) / （12）以及 OCR 边缘常识别出的头像/菜单圆圈符号。
 */
export function normalizeWechatTitle(raw) {
  let s = String(raw || '')
    .replace(/\s+/g, '')
    .replace(/[（(]\d+[）)]$/g, '')
    .trim()
  // 去掉 OCR 在聊天顶栏左右边缘偶尔误识的图标伪字符（如 O / 0 / · / • / ○ / □）
  s = s.replace(/^[O0o·•○□\[\]<>|…\-]+/, '').replace(/[O0o·•○□\[\]<>|…\-]+$/, '')
  return s.toLowerCase()
}

/**
 * 防发错人硬核对算法：
 * 校验 PC 微信顶栏 OCR 读出的聊天对象名是否与确认卡指定的收件人一致。
 */
export function verifyWechatHeaderMatch(expectedRecipient, rawOcrHeader) {
  const target = normalizeWechatTitle(expectedRecipient)
  const header = normalizeWechatTitle(rawOcrHeader)
  if (!target || !header) {
    return { matched: false, normalizedTarget: target, normalizedHeader: header }
  }
  if (header === target) {
    return { matched: true, normalizedTarget: target, normalizedHeader: header }
  }
  // 长度 >= 2 时允许顶栏包含完整目标名（顶栏可能附带企业后缀或状态图标）
  if (target.length >= 2 && header.includes(target)) {
    return { matched: true, normalizedTarget: target, normalizedHeader: header }
  }
  // 若目标名含 emoji 导致 OCR 漏掉 1-2 个字符，要求去符号后的有效中文/字母数字覆盖率 >= 80%（且至少 2 字）
  const stripNonWord = (str) => str.replace(/[^\u4e00-\u9fa5a-z0-9]/gi, '')
  const tCore = stripNonWord(target)
  const hCore = stripNonWord(header)
  if (tCore.length >= 2 && hCore) {
    if (hCore === tCore || hCore.includes(tCore)) {
      return { matched: true, normalizedTarget: tCore, normalizedHeader: hCore }
    }
    let hits = 0
    for (const ch of tCore) {
      if (hCore.includes(ch)) hits += 1
    }
    if (hits >= 2 && hits / tCore.length >= 0.8 && hCore.length <= tCore.length + 4) {
      return { matched: true, normalizedTarget: tCore, normalizedHeader: hCore }
    }
  }
  return { matched: false, normalizedTarget: target, normalizedHeader: header }
}

/**
 * 生成执行 PC 微信 4.x（Weixin.exe / WeChat.exe）安全填入或发送的 PowerShell 脚本：
 * 1. DPI 感知定位并前置微信主窗口；
 * 2. 保存用户原剪贴板，Ctrl+F 搜索精确收件人并回车进入聊天窗；
 * 3. 用 PrintWindow + WinRT 中文 OCR 截取聊天窗顶部标题栏，返回给 Node 做防发错人硬核对；
 * 4. 仅当核对通过才点击右侧输入框粘贴正文；mode=fill 停在输入框，mode=send 才按回车发送；
 * 5. finally 中还原用户原剪贴板。
 */
function buildWechatAutomationScript({ recipientB64, messageB64, mode }) {
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    'Add-Type -AssemblyName System.Drawing;',
    'Add-Type -AssemblyName System.Windows.Forms;',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime;',
    'Add-Type @"',
    'using System;',
    'using System.Text;',
    'using System.Runtime.InteropServices;',
    'public class DshWxWin {',
    '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
    '  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }',
    '  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);',
    '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);',
    '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
    '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
    '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
    '  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);',
    '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
    '  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);',
    '  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);',
    '  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint cButtons, UIntPtr dwExtraInfo);',
    '  public static IntPtr FindWechatMain(uint[] pids) {',
    '    IntPtr best = IntPtr.Zero; int bestArea = 0;',
    '    EnumWindows((h, l) => {',
    '      uint pid; GetWindowThreadProcessId(h, out pid);',
    '      if (Array.IndexOf(pids, pid) >= 0) {',
    '        var tb = new StringBuilder(128); GetWindowText(h, tb, 128);',
    '        string title = tb.ToString();',
    '        RECT r; GetWindowRect(h, out r);',
    '        int w = r.Right - r.Left, ht = r.Bottom - r.Top;',
    '        if ((title == "微信" || title == "WeChat") && w >= 400 && ht >= 300) {',
    '          if (w * ht > bestArea) { bestArea = w * ht; best = h; }',
    '        }',
    '      }',
    '      return true;',
    '    }, IntPtr.Zero);',
    '    return best;',
    '  }',
    '  public static bool ForceForeground(IntPtr hwnd) {',
    '    ShowWindow(hwnd, 9);',
    '    ShowWindow(hwnd, 5);',
    '    IntPtr fg = GetForegroundWindow();',
    '    uint curTid = GetCurrentThreadId();',
    '    uint p1; uint fgTid = GetWindowThreadProcessId(fg, out p1);',
    '    uint p2; uint tgTid = GetWindowThreadProcessId(hwnd, out p2);',
    '    if (fgTid != curTid) AttachThreadInput(curTid, fgTid, true);',
    '    if (tgTid != curTid) AttachThreadInput(curTid, tgTid, true);',
    '    keybd_event(0x12, 0, 0, UIntPtr.Zero);',
    '    keybd_event(0x12, 0, 2, UIntPtr.Zero);',
    '    BringWindowToTop(hwnd);',
    '    bool ok = SetForegroundWindow(hwnd);',
    '    if (tgTid != curTid) AttachThreadInput(curTid, tgTid, false);',
    '    if (fgTid != curTid) AttachThreadInput(curTid, fgTid, false);',
    '    return ok;',
    '  }',
    '}',
    '"@;',
    '[DshWxWin]::SetProcessDPIAware() | Out-Null;',
    `$recipient = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${recipientB64}'));`,
    `$message = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${messageB64}'));`,
    `$mode = '${mode === 'send' ? 'send' : 'fill'}';`,
    '[uint32[]]$wxPids = @(Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue | ForEach-Object { [uint32]$_.Id });',
    'if (-not $wxPids -or $wxPids.Length -eq 0) { ConvertTo-Json @{ ok=$false; code="WECHAT_NOT_RUNNING"; error="未检测到运行中的 PC 微信，请先打开并登录微信客户端。" } -Compress; exit 0 };',
    '$hwnd = [DshWxWin]::FindWechatMain($wxPids);',
    'if ($hwnd -eq [IntPtr]::Zero) {',
    '  $p = Get-Process -Name Weixin,WeChat -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1;',
    '  if ($p) { $hwnd = $p.MainWindowHandle }',
    '};',
    'if ($hwnd -eq [IntPtr]::Zero) { ConvertTo-Json @{ ok=$false; code="WECHAT_NOT_RUNNING"; error="未找到 PC 微信主窗口（若微信收在托盘中，请先点击托盘图标展开一次）。" } -Compress; exit 0 };',
    '$prevClip = $null; try { $prevClip = Get-Clipboard -Raw -ErrorAction Stop } catch {};',
    '$tmpImg = Join-Path $env:TEMP ("dsh_wx_hdr_" + $PID + "_" + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ".png");',
    'try {',
    '  [DshWxWin]::ForceForeground($hwnd) | Out-Null;',
    '  Start-Sleep -Milliseconds 380;',
    '  $rect = New-Object DshWxWin+RECT;',
    '  [DshWxWin]::GetWindowRect($hwnd, [ref]$rect) | Out-Null;',
    '  $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top;',
    '  if ($w -lt 300 -or $h -lt 200) { ConvertTo-Json @{ ok=$false; code="WECHAT_WINDOW_TOO_SMALL"; error="PC 微信窗口尺寸异常，请先展开微信主窗口。" } -Compress; exit 0 };',
    '  # 先点一下微信主窗左上角安全区确保 Qt6 键盘焦点彻底落入微信，再 Ctrl+F 搜精确收件人',
    '  $fx = [int]($rect.Left + $w * 0.14); $fy = [int]($rect.Top + 36);',
    '  [DshWxWin]::SetCursorPos($fx, $fy) | Out-Null;',
    '  [DshWxWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero);',
    '  [DshWxWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero);',
    '  Start-Sleep -Milliseconds 120;',
    '  [System.Windows.Forms.SendKeys]::SendWait("^f");',
    '  Start-Sleep -Milliseconds 320;',
    '  Set-Clipboard -Value $recipient;',
    '  Start-Sleep -Milliseconds 80;',
    '  [System.Windows.Forms.SendKeys]::SendWait("^a");',
    '  Start-Sleep -Milliseconds 60;',
    '  [System.Windows.Forms.SendKeys]::SendWait("^v");',
    '  Start-Sleep -Milliseconds 750;',
    '  [System.Windows.Forms.SendKeys]::SendWait("{ENTER}");',
    '  Start-Sleep -Milliseconds 580;',
    '  # 截取右侧聊天窗顶栏做 WinRT OCR 核对（前台优先 CopyFromScreen，空结果自动回退 PrintWindow）',
    '  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime];',
    '  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime];',
    '  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime];',
    "  $asTaskG = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0];",
    '  function Aw($t,$ty){ $nt = $asTaskG.MakeGenericMethod($ty).Invoke($null,@($t)); $nt.Wait(-1)|Out-Null; $nt.Result }',
    '  function OcrFile($imgPath){',
    '    $f = Aw ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imgPath)) ([Windows.Storage.StorageFile]);',
    '    $s = Aw ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);',
    '    $d = Aw ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder]);',
    '    $sb = Aw ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]);',
    '    $e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages();',
    '    $res = Aw ($e.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult]);',
    '    return [string]$res.Text',
    '  }',
    '  [DshWxWin]::GetWindowRect($hwnd, [ref]$rect) | Out-Null;',
    '  $w = $rect.Right - $rect.Left; $h = $rect.Bottom - $rect.Top;',
    '  $cx = [int]($w * 0.24); $cw = [int]($w * 0.68); $ch = [Math]::Min(120, $h);',
    '  $bmpS = New-Object System.Drawing.Bitmap($cw, $ch);',
    '  $gs = [System.Drawing.Graphics]::FromImage($bmpS);',
    '  $gs.CopyFromScreen($rect.Left + $cx, $rect.Top, 0, 0, (New-Object System.Drawing.Size($cw, $ch)));',
    '  $gs.Dispose();',
    '  $bmpS.Save($tmpImg, [System.Drawing.Imaging.ImageFormat]::Png);',
    '  $bmpS.Dispose();',
    '  $hdrText = OcrFile $tmpImg;',
    '  if (-not ($hdrText -replace "\\s+","")) {',
    '    $bmp = New-Object System.Drawing.Bitmap($w, $h);',
    '    $g = [System.Drawing.Graphics]::FromImage($bmp);',
    '    $hdc = $g.GetHdc();',
    '    [DshWxWin]::PrintWindow($hwnd, $hdc, 2) | Out-Null;',
    '    $g.ReleaseHdc($hdc); $g.Dispose();',
    '    $crop = $bmp.Clone((New-Object System.Drawing.Rectangle($cx, 0, $cw, $ch)), $bmp.PixelFormat);',
    '    $crop.Save($tmpImg, [System.Drawing.Imaging.ImageFormat]::Png);',
    '    $crop.Dispose(); $bmp.Dispose();',
    '    $hdrText = OcrFile $tmpImg;',
    '  }',
    '  # 在 PowerShell 内同步做防发错人硬核对（未命中绝不粘贴也不发送！）',
    '  function NormWx([string]$x){',
    '    $z = ($x -replace "\\s+","") -replace "[（(]\\d+[）)]$","";',
    '    $z = ($z -replace "^[O0o·•○□\\[\\]<>|…\\-]+","") -replace "[O0o·•○□\\[\\]<>|…\\-]+$","";',
    '    return $z.ToLower()',
    '  }',
    '  $nt = NormWx $recipient; $nh = NormWx $hdrText;',
    '  $matched = $false;',
    '  if ($nt -and $nh) {',
    '    if ($nh -eq $nt -or ($nt.Length -ge 2 -and $nh.Contains($nt))) { $matched = $true }',
    '    else {',
    '      $tc = $nt -replace "[^\\u4e00-\\u9fa5a-z0-9]","";',
    '      $hc = $nh -replace "[^\\u4e00-\\u9fa5a-z0-9]","";',
    '      if ($tc.Length -ge 2 -and $hc) {',
    '        if ($hc -eq $tc -or $hc.Contains($tc)) { $matched = $true }',
    '        else {',
    '          $hits = 0; foreach ($ch in $tc.ToCharArray()) { if ($hc.Contains([string]$ch)) { $hits++ } };',
    '          if ($hits -ge 2 -and ($hits / $tc.Length) -ge 0.8 -and $hc.Length -le ($tc.Length + 4)) { $matched = $true }',
    '        }',
    '      }',
    '    }',
    '  }',
    '  if (-not $matched) {',
    '    ConvertTo-Json @{ ok=$false; code="HEADER_MISMATCH"; headerMismatch=$true; expected=$recipient; detectedHeader=$hdrText; error=("防发错人拦截：微信当前打开的聊天窗顶部识别为「" + ($hdrText -replace "\\s+","") + "」，与目标「" + $recipient + "」不一致，已中止填入和发送。") } -Compress;',
    '    exit 0',
    '  }',
    '  # 核对通过：点入右侧消息输入框并粘贴正文',
    '  $ix = [int]($rect.Left + $w * 0.58); $iy = [int]($rect.Top + $h * 0.87);',
    '  [DshWxWin]::SetCursorPos($ix, $iy) | Out-Null;',
    '  [DshWxWin]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero);',
    '  [DshWxWin]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero);',
    '  Start-Sleep -Milliseconds 200;',
    '  Set-Clipboard -Value $message;',
    '  Start-Sleep -Milliseconds 80;',
    '  [System.Windows.Forms.SendKeys]::SendWait("^v");',
    '  Start-Sleep -Milliseconds 180;',
    '  if ($mode -eq "send") {',
    '    [System.Windows.Forms.SendKeys]::SendWait("{ENTER}");',
    '    Start-Sleep -Milliseconds 150;',
    '  }',
    '  ConvertTo-Json @{ ok=$true; mode=$mode; recipient=$recipient; verifiedHeader=($hdrText -replace "\\s+","") } -Compress;',
    '} finally {',
    '  if (Test-Path $tmpImg) { Remove-Item $tmpImg -Force -ErrorAction SilentlyContinue };',
    '  if ($null -ne $prevClip) { try { Set-Clipboard -Value $prevClip } catch {} };',
    '}'
  ].join('\n')
}

export async function executePcWechatSend({ recipient = '', message = '', mode = 'fill', runPs = null } = {}) {
  const cleanRecipient = String(recipient || '').replace(/[\r\n\t]+/g, ' ').trim()
  const cleanMessage = String(message || '').trim()
  const cleanMode = String(mode || 'fill').trim().toLowerCase() === 'send' ? 'send' : 'fill'

  if (!cleanRecipient || cleanRecipient.length > 80) {
    return { ok: false, code: 'INVALID_RECIPIENT', error: '收件人名称不能为空且不超过 80 字' }
  }
  if (!cleanMessage || cleanMessage.length > 4000) {
    return { ok: false, code: 'INVALID_MESSAGE', error: '发送内容不能为空且不超过 4000 字' }
  }
  if (process.platform !== 'win32' && !runPs) {
    return { ok: false, code: 'UNSUPPORTED_OS', error: 'PC 微信发送目前仅支持 Windows 环境' }
  }

  const script = buildWechatAutomationScript({
    recipientB64: Buffer.from(cleanRecipient, 'utf8').toString('base64'),
    messageB64: Buffer.from(cleanMessage, 'utf8').toString('base64'),
    mode: cleanMode
  })

  try {
    let rawOut = ''
    if (typeof runPs === 'function') {
      rawOut = await runPs(script, { recipient: cleanRecipient, message: cleanMessage, mode: cleanMode })
    } else {
      const encoded = Buffer.from(script, 'utf16le').toString('base64')
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-STA', '-EncodedCommand', encoded],
        { timeout: 15_000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
      )
      rawOut = String(stdout || '')
    }
    const lines = String(rawOut || '').trim().split(/\r?\n/).filter(Boolean)
    const lastLine = lines[lines.length - 1] || ''
    const parsed = JSON.parse(lastLine)
    return {
      ...parsed,
      recipient: cleanRecipient,
      mode: cleanMode,
      messagePreview: cleanMessage.slice(0, 120)
    }
  } catch (err) {
    return {
      ok: false,
      code: 'WECHAT_SEND_ERROR',
      error: `PC 微信操作失败：${String((err && err.message) || err)}`
    }
  }
}
