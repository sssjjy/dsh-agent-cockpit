import { execFile } from 'node:child_process'
import dgram from 'node:dgram'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_ADB_TIMEOUT_MS = 12_000
const UI_DUMP_REMOTE_PATH = '/sdcard/dsh_phone_ui.xml'
const SCREEN_REMOTE_PATH = '/sdcard/dsh_phone_screen.png'
const MAX_SCREEN_ITEMS = 60

/**
 * 支付/下单硬性安全红线：
 * 无论通过文字匹配还是坐标点击（无论是 XML 控件树还是 OCR 识别结果），
 * 凡命中以下高风险按钮一律硬拦截，强制停在「确认订单 / 结算页」由用户在妙享桌面或手机上手动付款。
 */
export const BLOCKED_PAYMENT_REGEX =
  /(提交订单|立即支付|确认支付|极速支付|免密支付|确认付款|立即付款|去支付|指纹支付|人脸支付|刷脸支付|输入支付密码|确认交易|开通免密|立即下单|确认下单|支付\s*[¥￥]\s*\d)/i

export const CHECKOUT_PAGE_HINT_REGEX =
  /(提交订单|确认订单|立即支付|极速支付|实付|待支付|合计\s*[¥￥])/i

export const APP_PACKAGE_ALIASES = Object.freeze({
  淘宝: 'com.taobao.taobao',
  淘宝闪购: 'com.taobao.taobao',
  闪购: 'com.taobao.taobao',
  taobao: 'com.taobao.taobao',
  美团: 'com.sankuai.meituan',
  美团外卖: 'com.sankuai.meituan',
  meituan: 'com.sankuai.meituan',
  饿了么: 'me.ele',
  eleme: 'me.ele',
  京东: 'com.jingdong.app.mall',
  京东外卖: 'com.jingdong.app.mall',
  jd: 'com.jingdong.app.mall',
  支付宝: 'com.eg.android.AlipayGphone',
  alipay: 'com.eg.android.AlipayGphone',
  微信: 'com.tencent.mm',
  wechat: 'com.tencent.mm',
  设置: 'com.android.settings',
  settings: 'com.android.settings'
})

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function getPhoneConfigFile(customConfigFile = '') {
  if (customConfigFile) return customConfigFile
  return path.join(getDshHome(), 'agent-cockpit', 'phone-config.json')
}

export function readPhoneConfig(configFile = '') {
  const file = getPhoneConfigFile(configFile)
  try {
    if (!fs.existsSync(file)) return {}
    const raw = fs.readFileSync(file, 'utf8')
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = JSON.parse(clean)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function savePhoneConfig(patch = {}, configFile = '') {
  const file = getPhoneConfigFile(configFile)
  const prev = readPhoneConfig(file)
  const next = { ...prev, ...patch, updatedAt: Date.now() }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
  return next
}

export function resolveAdbBinary(explicitAdbPath = '', configFile = '') {
  const cfg = readPhoneConfig(configFile)
  const candidates = [
    explicitAdbPath,
    process.env.DSH_ADB_PATH,
    cfg.adbPath,
    path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    path.join(os.homedir(), 'scoop', 'shims', 'adb.exe'),
    'C:\\platform-tools\\adb.exe',
    path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb')
  ].filter(Boolean)

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p
    } catch { /* ignore */ }
  }
  return ''
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

export function parseBounds(raw) {
  const m = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(String(raw || '').trim())
  if (!m) return null
  const x1 = Number(m[1])
  const y1 = Number(m[2])
  const x2 = Number(m[3])
  const y2 = Number(m[4])
  if (x2 <= x1 || y2 <= y1) return null
  return {
    x1,
    y1,
    x2,
    y2,
    w: x2 - x1,
    h: y2 - y1,
    cx: Math.round((x1 + x2) / 2),
    cy: Math.round((y1 + y2) / 2)
  }
}

/**
 * 解析 Android uiautomator XML，提取紧凑可交互节点列表与完整节点表（用于安全红线坐标反查）。
 */
export function parseUiHierarchyXml(xmlText, maxItems = MAX_SCREEN_ITEMS) {
  const src = String(xmlText || '')
  const allNodes = []
  const nodeRe = /<node\s+([^>]+?)\/?>/g
  let match
  while ((match = nodeRe.exec(src)) !== null) {
    const attrsStr = match[1]
    const attrs = {}
    const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g
    let am
    while ((am = attrRe.exec(attrsStr)) !== null) {
      attrs[am[1]] = decodeXmlEntities(am[2])
    }
    const bounds = parseBounds(attrs.bounds)
    if (!bounds) continue
    const text = String(attrs.text || '').trim()
    const desc = String(attrs['content-desc'] || '').trim()
    const label = text || desc
    const fullRid = String(attrs['resource-id'] || '').trim()
    const rid = fullRid.includes(':id/') ? fullRid.split(':id/')[1] : fullRid
    const cls = String(attrs.class || '').trim()
    const pkg = String(attrs.package || '').trim()
    allNodes.push({
      text,
      desc,
      label,
      rid,
      cls,
      pkg,
      clickable: attrs.clickable === 'true',
      editable: cls.includes('EditText'),
      scrollable: attrs.scrollable === 'true',
      focused: attrs.focused === 'true',
      bounds
    })
  }

  const seen = new Set()
  const items = []
  let checkoutDetected = false
  let fgPackage = ''

  for (const n of allNodes) {
    if (!fgPackage && n.pkg && n.pkg !== 'com.android.systemui') fgPackage = n.pkg
    const combined = `${n.text} ${n.desc}`.trim()
    if (combined && CHECKOUT_PAGE_HINT_REGEX.test(combined)) {
      checkoutDetected = true
    }
    const isMeaningful = Boolean(n.label || n.editable)
    if (!isMeaningful) continue
    if (!n.editable && /^[a-z0-9_]+$/i.test(n.label) && n.label.includes('_')) continue
    const key = `${n.label}|${Math.round(n.bounds.cx / 24)}|${Math.round(n.bounds.cy / 24)}`
    if (seen.has(key)) continue
    seen.add(key)

    const blocked = Boolean(combined && BLOCKED_PAYMENT_REGEX.test(combined))
    const entry = {
      i: items.length + 1,
      text: n.label.slice(0, 60),
      x: n.bounds.cx,
      y: n.bounds.cy
    }
    if (n.editable) entry.editable = true
    else if (n.clickable) entry.clickable = true
    if (n.rid) entry.id = n.rid.slice(0, 40)
    if (blocked) entry.blockedPayment = true
    items.push(entry)
    if (items.length >= maxItems) break
  }

  return {
    source: 'xml',
    fgPackage,
    checkoutDetected,
    totalNodes: allNodes.length,
    items,
    allNodes
  }
}

/**
 * 将本地 Windows OCR 返回的文本行转换成与 XML 控件树统一的结构，供淘宝闪购等 Themis/WebView 容器无缝使用。
 */
export function buildOcrScreenData(ocrLines, { fgPackage = '', maxItems = MAX_SCREEN_ITEMS } = {}) {
  const allNodes = []
  const items = []
  let checkoutDetected = false

  for (const raw of (Array.isArray(ocrLines) ? ocrLines : [])) {
    const text = String((raw && raw.text) || '').replace(/\s+/g, '').trim()
    if (!text) continue
    const x1 = Math.max(0, Math.round(Number(raw.x1) || 0))
    const y1 = Math.max(0, Math.round(Number(raw.y1) || 0))
    const x2 = Math.max(x1 + 4, Math.round(Number(raw.x2) || (x1 + 40)))
    const y2 = Math.max(y1 + 4, Math.round(Number(raw.y2) || (y1 + 24)))
    const cx = Math.round((x1 + x2) / 2)
    const cy = Math.round((y1 + y2) / 2)
    // 跳过手机最顶部状态栏时间/电量噪声（y < 110）
    if (cy < 110) continue
    const bounds = { x1, y1, x2, y2, w: x2 - x1, h: y2 - y1, cx, cy }
    allNodes.push({
      text,
      desc: '',
      label: text,
      rid: '',
      cls: 'OcrLine',
      pkg: fgPackage,
      clickable: true,
      editable: false,
      scrollable: false,
      focused: false,
      bounds
    })
    if (CHECKOUT_PAGE_HINT_REGEX.test(text)) checkoutDetected = true
    if (items.length < maxItems) {
      const blocked = BLOCKED_PAYMENT_REGEX.test(text)
      items.push({
        i: items.length + 1,
        text: text.slice(0, 60),
        x: cx,
        y: cy,
        ...(blocked ? { blockedPayment: true } : {})
      })
    }
  }

  return {
    source: 'ocr',
    fgPackage,
    checkoutDetected,
    totalNodes: allNodes.length,
    items,
    allNodes
  }
}

/**
 * 支付/下单硬拦截检查：
 * - 按文字点击：直接检查 targetText 及命中的节点文案；
 * - 按坐标点击：反查所有覆盖 (x, y) 且面积不过大的节点（含 OCR 识别框，容差 ±18px），命中支付红线立即拦截！
 */
export function checkPaymentSafetyGuard({ text = '', x = null, y = null, allNodes = [] } = {}) {
  const cleanText = String(text || '').trim()
  if (cleanText && BLOCKED_PAYMENT_REGEX.test(cleanText)) {
    return {
      blocked: true,
      matchedLabel: cleanText,
      reason: `已触发支付安全红线：禁止自动点击「${cleanText}」，请提醒用户在妙享桌面或手机上核对地址与金额后手动确认下单付款。`
    }
  }
  if (Number.isFinite(x) && Number.isFinite(y) && Array.isArray(allNodes) && allNodes.length) {
    for (const n of allNodes) {
      if (!n || !n.bounds) continue
      const b = n.bounds
      const pad = n.cls === 'OcrLine' ? 24 : 0
      if (x < (b.x1 - pad) || x > (b.x2 + pad) || y < (b.y1 - pad) || y > (b.y2 + pad)) continue
      if (b.w > 1100 && b.h > 420) continue
      const combined = `${n.text || ''} ${n.desc || ''}`.trim()
      if (combined && BLOCKED_PAYMENT_REGEX.test(combined)) {
        return {
          blocked: true,
          matchedLabel: combined.slice(0, 40),
          reason: `已触发支付安全红线：坐标 (${x}, ${y}) 命中受保护按钮「${combined.slice(0, 40)}」，禁止自动下单或支付，请通知用户在妙享桌面或手机上手动付款。`
        }
      }
    }
  }
  return { blocked: false }
}

function findNodeByText(parsed, queryText) {
  const q = String(queryText || '').trim().toLowerCase()
  if (!q || !parsed || !Array.isArray(parsed.allNodes)) return null
  const exact = []
  const partial = []
  for (const n of parsed.allNodes) {
    const t = String(n.text || '').trim().toLowerCase()
    const d = String(n.desc || '').trim().toLowerCase()
    const lbl = t || d
    if (!lbl) continue
    if (t === q || d === q) exact.push(n)
    else if (lbl.includes(q)) partial.push(n)
  }
  const pool = exact.length ? exact : partial
  if (!pool.length) return null
  pool.sort((a, b) => {
    const ca = a.clickable ? 0 : 1
    const cb = b.clickable ? 0 : 1
    if (ca !== cb) return ca - cb
    return (a.bounds.w * a.bounds.h) - (b.bounds.w * b.bounds.h)
  })
  return pool[0]
}

async function sleepMs(ms) {
  const wait = Math.max(0, Math.min(6000, Number(ms) || 0))
  if (wait <= 0) return
  await new Promise((r) => setTimeout(r, wait))
}

function createDefaultRunner(adbBin) {
  return async function runAdb(args, timeoutMs = DEFAULT_ADB_TIMEOUT_MS) {
    const { stdout, stderr } = await execFileAsync(adbBin, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    })
    return {
      stdout: String(stdout || ''),
      stderr: String(stderr || '')
    }
  }
}

async function defaultClipboardSetter(text) {
  if (process.platform !== 'win32') return { ok: false, prev: null }
  let prev = null
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-Command', '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
      { timeout: 3000, windowsHide: true }
    )
    prev = String(stdout || '')
  } catch { /* clipboard may be non-text */ }

  const b64 = Buffer.from(String(text || ''), 'utf8').toString('base64')
  const psScript = `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
    timeout: 4000,
    windowsHide: true
  })
  return { ok: true, prev }
}

async function defaultClipboardRestorer(prev) {
  if (process.platform !== 'win32' || prev === null || prev === undefined) return
  try {
    const b64 = Buffer.from(String(prev), 'utf8').toString('base64')
    const psScript = `$t = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')); Set-Clipboard -Value $t`
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psScript], {
      timeout: 3000,
      windowsHide: true
    })
  } catch { /* ignore */ }
}

/**
 * Windows 原生 WinRT OCR（零安装、支持简体中文、单次 ~350ms），专门用于读取淘宝闪购/小程序/WebView 画面。
 */
async function defaultWindowsOcrReader(pngPath) {
  if (process.platform !== 'win32' || !pngPath || !fs.existsSync(pngPath)) return []
  const b64Path = Buffer.from(pngPath, 'utf8').toString('base64')
  const ps = [
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;',
    `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64Path}'));`,
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime;',
    '$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime];',
    '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime];',
    '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime];',
    "$asTaskG = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0];",
    'function Aw($t,$ty){ $nt = $asTaskG.MakeGenericMethod($ty).Invoke($null,@($t)); $nt.Wait(-1)|Out-Null; $nt.Result }',
    '$f = Aw ([Windows.Storage.StorageFile]::GetFileFromPathAsync($p)) ([Windows.Storage.StorageFile]);',
    '$s = Aw ($f.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]);',
    '$d = Aw ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder]);',
    '$b = Aw ($d.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]);',
    '$e = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages();',
    '$r = Aw ($e.RecognizeAsync($b)) ([Windows.Media.Ocr.OcrResult]);',
    '$out = @();',
    'foreach($ln in $r.Lines){',
    '  $ws = $ln.Words; if(-not $ws -or $ws.Count -eq 0){ continue }',
    '  $x1=99999; $y1=99999; $x2=0; $y2=0;',
    '  foreach($w in $ws){ $br=$w.BoundingRect; if($br.X -lt $x1){$x1=$br.X}; if($br.Y -lt $y1){$y1=$br.Y}; if(($br.X+$br.Width) -gt $x2){$x2=$br.X+$br.Width}; if(($br.Y+$br.Height) -gt $y2){$y2=$br.Y+$br.Height} }',
    '  $out += @{ text=($ln.Text -replace "\\s+",""); x1=[int]$x1; y1=[int]$y1; x2=[int]$x2; y2=[int]$y2 }',
    '}',
    'ConvertTo-Json -InputObject $out -Compress'
  ].join(' ')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], {
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  })
  const raw = String(stdout || '').trim()
  if (!raw) return []
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : (parsed ? [parsed] : [])
}

function parseConnectedDevices(devicesStdout) {
  const list = []
  for (const line of String(devicesStdout || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const serial = parts[0]
    const state = parts[1]
    const modelMatch = /model:(\S+)/.exec(trimmed)
    list.push({ serial, state, model: modelMatch ? modelMatch[1] : '' })
  }
  return list
}

function parseMdnsEndpoints(mdnsStdout) {
  const endpoints = []
  for (const line of String(mdnsStdout || '').split(/\r?\n/)) {
    if (!line.includes('_adb-tls-connect._tcp')) continue
    const m = /(\d+\.\d+\.\d+\.\d+:\d+)/.exec(line)
    if (m) endpoints.push(m[1])
  }
  return endpoints
}

const VIRTUAL_NIC_RE = /(vEthernet|Tailscale|WSL|Loopback|VMware|VirtualBox|Hyper-V|ZeroTier|utun|Meta|Clash|Mihomo|Radmin|Hamachi|WireGuard|TAP-|TUN)/i
const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const ADB_TLS_SERVICE = '_adb-tls-connect._tcp.local'

function encodeDnsName(name) {
  const parts = String(name || '').replace(/\.+$/, '').split('.').filter(Boolean)
  const chunks = []
  for (const part of parts) {
    const buf = Buffer.from(part, 'utf8')
    chunks.push(Buffer.from([buf.length]), buf)
  }
  chunks.push(Buffer.from([0]))
  return Buffer.concat(chunks)
}

function buildMdnsPtrQuery(serviceType = ADB_TLS_SERVICE) {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0, 0) // ID = 0 per RFC 6762
  header.writeUInt16BE(0, 2) // Standard query
  header.writeUInt16BE(1, 4) // QDCOUNT = 1
  const qname = encodeDnsName(serviceType)
  const qtail = Buffer.alloc(4)
  qtail.writeUInt16BE(12, 0) // QTYPE = PTR
  qtail.writeUInt16BE(0x8001, 2) // QCLASS = IN + QU (request unicast response so port 0 socket receives it directly)
  return Buffer.concat([header, qname, qtail])
}

function readDnsName(buf, offset, depth = 0) {
  if (!Buffer.isBuffer(buf) || offset < 0 || offset >= buf.length || depth > 16) {
    return { name: '', nextOffset: buf ? buf.length : 0 }
  }
  const labels = []
  let pos = offset
  let jumped = false
  let endOffset = offset

  while (pos < buf.length) {
    const len = buf[pos]
    if (len === 0) {
      if (!jumped) endOffset = pos + 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) break
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1]
      if (!jumped) endOffset = pos + 2
      if (ptr >= buf.length || ptr === pos) break
      const sub = readDnsName(buf, ptr, depth + 1)
      if (sub.name) labels.push(sub.name)
      jumped = true
      break
    }
    pos += 1
    if (pos + len > buf.length) break
    labels.push(buf.toString('utf8', pos, pos + len))
    pos += len
    if (!jumped) endOffset = pos
  }
  return { name: labels.join('.'), nextOffset: endOffset }
}

/**
 * 解析单帧 RFC 6762 mDNS 响应包，提取匹配 `_adb-tls-connect._tcp.local` 的 SRV/A/TXT 记录。
 */
export function parseMdnsAdbPacket(buf, senderIp = '', serviceType = ADB_TLS_SERVICE) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return []
  const qdCount = buf.readUInt16BE(4)
  const anCount = buf.readUInt16BE(6)
  const nsCount = buf.readUInt16BE(8)
  const arCount = buf.readUInt16BE(10)
  const totalRr = anCount + nsCount + arCount
  if (totalRr <= 0) return []

  let pos = 12
  for (let i = 0; i < qdCount && pos < buf.length; i++) {
    const q = readDnsName(buf, pos)
    pos = q.nextOffset + 4
  }

  const srvList = []
  const aMap = new Map()
  const txtMap = new Map()

  for (let i = 0; i < totalRr && pos + 10 <= buf.length; i++) {
    const rrName = readDnsName(buf, pos)
    pos = rrName.nextOffset
    if (pos + 10 > buf.length) break
    const type = buf.readUInt16BE(pos)
    const rdlength = buf.readUInt16BE(pos + 8)
    const rdataStart = pos + 10
    const rdataEnd = rdataStart + rdlength
    if (rdataEnd > buf.length) break

    const lowerName = rrName.name.toLowerCase()
    if (type === 33 && rdlength >= 6) {
      // SRV
      const port = buf.readUInt16BE(rdataStart + 4)
      const target = readDnsName(buf, rdataStart + 6).name
      srvList.push({ name: rrName.name, lowerName, port, target, targetLower: target.toLowerCase() })
    } else if (type === 1 && rdlength === 4) {
      // A
      const ip = `${buf[rdataStart]}.${buf[rdataStart + 1]}.${buf[rdataStart + 2]}.${buf[rdataStart + 3]}`
      aMap.set(lowerName, ip)
    } else if (type === 16 && rdlength > 0) {
      // TXT
      const txt = {}
      let tp = rdataStart
      while (tp < rdataEnd) {
        const slen = buf[tp]
        tp += 1
        if (slen === 0 || tp + slen > rdataEnd) break
        const kv = buf.toString('utf8', tp, tp + slen)
        tp += slen
        const eq = kv.indexOf('=')
        if (eq > 0) txt[kv.slice(0, eq)] = kv.slice(eq + 1)
      }
      txtMap.set(lowerName, txt)
    }
    pos = rdataEnd
  }

  const targetSuffix = String(serviceType || ADB_TLS_SERVICE).replace(/\.+$/, '').toLowerCase()
  const results = []
  const seen = new Set()
  for (const srv of srvList) {
    if (!srv.lowerName.endsWith(targetSuffix)) continue
    if (!Number.isInteger(srv.port) || srv.port <= 0 || srv.port > 65535) continue
    const resolvedIp = aMap.get(srv.targetLower) || (/^\d+\.\d+\.\d+\.\d+$/.test(String(senderIp || '')) ? String(senderIp) : '')
    if (!resolvedIp) continue
    const endpoint = `${resolvedIp}:${srv.port}`
    if (seen.has(endpoint)) continue
    seen.add(endpoint)
    const txt = txtMap.get(srv.lowerName) || {}
    results.push({
      endpoint,
      ip: resolvedIp,
      port: srv.port,
      serviceName: srv.name,
      target: srv.target,
      name: txt.name || '',
      givenName: txt.given_name || ''
    })
  }
  return results
}

/**
 * 快速检测 `IP:PORT` TCP 端口是否可达（拒绝连接 ~5ms 立即返回，避免 `adb connect` 对失效旧端口空等 3~4 秒）。
 */
export async function isTcpEndpointReachable(endpoint, timeoutMs = 450) {
  const m = /^(\d+\.\d+\.\d+\.\d+):(\d+)$/.exec(String(endpoint || '').trim())
  if (!m) return false
  const host = m[1]
  const port = Number(m[2])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return false
  return await new Promise((resolve) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    const sock = net.connect({ host, port })
    sock.setTimeout(Math.max(120, Number(timeoutMs) || 450))
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })
}

/**
 * 绕过 Windows 多网卡（Hyper-V vEthernet / Tailscale / WSL）导致 `adb mdns services` 丢包的问题：
 * 纯 Node.js `node:dgram` 向所有物理局域网 IPv4 网卡并发发送 RFC 6762 QU PTR 查询（若已知上次手机 IP 同时发单播探测），通常 ~260ms 即可发现小米手机最新无线调试端口。
 */
export async function discoverAdbMdnsEndpoints({
  timeoutMs = 1500,
  serviceType = ADB_TLS_SERVICE,
  earlySettleMs = 200,
  hintIp = ''
} = {}) {
  const ifaces = os.networkInterfaces()
  const physicalIps = []
  const fallbackIps = []

  for (const [name, addrs] of Object.entries(ifaces || {})) {
    for (const a of (addrs || [])) {
      if (!a || a.family !== 'IPv4' || a.internal || !a.address) continue
      if (VIRTUAL_NIC_RE.test(name)) {
        fallbackIps.push(a.address)
      } else {
        physicalIps.push(a.address)
      }
    }
  }

  const targetIps = physicalIps.length ? physicalIps : fallbackIps
  if (!targetIps.length) return []

  const cleanHintIp = /^\d+\.\d+\.\d+\.\d+$/.test(String(hintIp || '').trim()) ? String(hintIp).trim() : ''
  const queryBuf = buildMdnsPtrQuery(serviceType)
  const foundMap = new Map()

  return await new Promise((resolve) => {
    const sockets = []
    let finished = false
    let mainTimer = null
    let retryTimer = null
    let settleTimer = null

    const finish = () => {
      if (finished) return
      finished = true
      if (mainTimer) clearTimeout(mainTimer)
      if (retryTimer) clearTimeout(retryTimer)
      if (settleTimer) clearTimeout(settleTimer)
      for (const s of sockets) {
        try { s.close() } catch { /* ignore */ }
      }
      resolve(Array.from(foundMap.values()))
    }

    const sendFromSocket = (s) => {
      try { s.send(queryBuf, 0, queryBuf.length, MDNS_PORT, MDNS_ADDR) } catch { /* ignore */ }
      if (cleanHintIp) {
        try { s.send(queryBuf, 0, queryBuf.length, MDNS_PORT, cleanHintIp) } catch { /* ignore */ }
      }
    }

    const sendAll = () => {
      for (const s of sockets) sendFromSocket(s)
    }

    for (const ip of targetIps) {
      let sock
      try {
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      } catch {
        continue
      }
      sockets.push(sock)

      sock.on('error', () => { /* ignore per-interface errors */ })
      sock.on('message', (msg, rinfo) => {
        const items = parseMdnsAdbPacket(msg, rinfo && rinfo.address, serviceType)
        if (!items.length) return
        for (const item of items) {
          if (!foundMap.has(item.endpoint)) foundMap.set(item.endpoint, item)
        }
        if (foundMap.size > 0 && !settleTimer) {
          settleTimer = setTimeout(finish, Math.max(50, Number(earlySettleMs) || 200))
        }
      })

      try {
        sock.bind(0, ip, () => {
          if (finished) return
          try { sock.setMulticastTTL(255) } catch { /* ignore */ }
          try { sock.setMulticastInterface(ip) } catch { /* ignore */ }
          sendFromSocket(sock)
        })
      } catch {
        try { sock.close() } catch { /* ignore */ }
      }
    }

    if (!sockets.length) {
      finish()
      return
    }
    retryTimer = setTimeout(() => {
      if (!finished && foundMap.size === 0) sendAll()
    }, 350)
    mainTimer = setTimeout(finish, Math.max(300, Number(timeoutMs) || 1500))
  })
}

/**
 * 为 AI 娘构建 3 个无线手机控制工具（无线 ADB + 妙享桌面监看 + WinRT OCR 兜底 + 快捷直达宏 + 支付红线）：
 * 1. phone_status：检测/自动重连小米手机（mDNS 自动发现端口）
 * 2. phone_inspect：读取前台 App 与可交互屏幕元素（原生 XML 优先，淘宝闪购等 Themis/WebView 容器自动切换 350ms 本地中文 OCR）
 * 3. phone_action：支持 preset 快捷直达宏（淘宝闪购搜索/打开、美团外卖搜索/订单再来一单）、batch 批量复合步、单步 tap/input_text/swipe/key/open_app，全程硬拦截支付下单按钮
 */
export function buildJarvisPhoneTools({
  adbPath = '',
  configFile = '',
  runAdb: customRunAdb = null,
  setClipboard = defaultClipboardSetter,
  restoreClipboard = defaultClipboardRestorer,
  runOcr = defaultWindowsOcrReader
} = {}) {
  const adbBin = customRunAdb ? (adbPath || 'adb') : resolveAdbBinary(adbPath, configFile)
  if (!adbBin) return []

  const runAdb = customRunAdb || createDefaultRunner(adbBin)
  let cachedScreenSize = { width: 1200, height: 2670 }
  let screenSizeLoadedFor = ''

  async function ensureDeviceSerial(explicitEndpoint = '') {
    const cfg = readPhoneConfig(configFile)
    if (explicitEndpoint) {
      try {
        await runAdb(['connect', explicitEndpoint], 6000)
      } catch { /* check devices below */ }
    }

    const devRes = await runAdb(['devices', '-l'], 6000)
    const connected = parseConnectedDevices(devRes.stdout).filter((d) => d.state === 'device')
    if (connected.length) {
      const chosen = explicitEndpoint
        ? (connected.find((d) => d.serial === explicitEndpoint) || connected[0])
        : connected[0]
      if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(chosen.serial) && cfg.lastEndpoint !== chosen.serial) {
        try { savePhoneConfig({ adbPath: adbBin, lastEndpoint: chosen.serial, model: chosen.model || cfg.model || '' }, configFile) } catch { /* ignore */ }
      }
      return chosen
    }

    const candidates = []
    // 1) 若上次端口仍 TCP 可达，优先直连（手机息屏时 mDNS 可能休眠，但 TCP 端口仍开着，可秒连并唤醒屏幕）
    if (cfg.lastEndpoint && (customRunAdb || await isTcpEndpointReachable(cfg.lastEndpoint, 450))) {
      candidates.push(cfg.lastEndpoint)
    }
    // 2) 若端口变动，纯 Node.js 多网卡 mDNS 自动发现（绕过 Windows Hyper-V/Tailscale 虚拟网卡）
    if (!customRunAdb && !candidates.length) {
      try {
        const hintIp = String(cfg.lastEndpoint || '').split(':')[0] || ''
        const discovered = await discoverAdbMdnsEndpoints({ timeoutMs: 1500, hintIp })
        for (const item of discovered) {
          if (item.endpoint && !candidates.includes(item.endpoint)) candidates.push(item.endpoint)
        }
      } catch { /* ignore */ }
    }
    try {
      const mdns = await runAdb(['mdns', 'services'], 5000)
      for (const ep of parseMdnsEndpoints(mdns.stdout)) {
        if (!candidates.includes(ep)) candidates.push(ep)
      }
    } catch { /* ignore */ }
    if (cfg.lastEndpoint && !candidates.includes(cfg.lastEndpoint)) {
      candidates.push(cfg.lastEndpoint)
    }

    for (const ep of candidates) {
      try {
        await runAdb(['connect', ep], 6000)
        const after = parseConnectedDevices((await runAdb(['devices', '-l'], 5000)).stdout)
          .filter((d) => d.state === 'device')
        if (after.length) {
          const hit = after.find((d) => d.serial === ep) || after[0]
          try { savePhoneConfig({ adbPath: adbBin, lastEndpoint: hit.serial, model: hit.model || cfg.model || '' }, configFile) } catch { /* ignore */ }
          return hit
        }
      } catch { /* try next */ }
    }

    throw new Error(
      '当前未连上小米手机无线 ADB。请点亮手机屏幕并确认手机与电脑在同一 Wi-Fi 且「无线调试」开关已打开后重试（息屏休眠期间部分手机会暂停广播新端口）。'
    )
  }

  async function checkScreenPowerState(serial) {
    try {
      const res = await runAdb(['-s', serial, 'shell', 'dumpsys', 'window', 'policy'], 5000)
      const txt = String(res.stdout || '')
      const screenOff = /screenState=SCREEN_STATE_(?:OFF|DOZE)/i.test(txt)
      const keyguardShowing = /\bshowing=true\b/i.test(txt) || /\bisStatusBarKeyguard=true\b/i.test(txt)
      return { known: txt.length > 0, screenOff, keyguardShowing }
    } catch {
      return { known: false, screenOff: false, keyguardShowing: false }
    }
  }

  /**
   * 操作手机前自动检测亮屏与锁屏状态：
   * - 若处于息屏/AOD（SCREEN_STATE_OFF/DOZE），自动发 KEYCODE_WAKEUP(224) + wm dismiss-keyguard 唤醒；
   * - 若唤醒后仍处于密码/指纹锁屏（showing=true），立刻在 1 秒内明确回报 screenLocked=true，避免 AI 盲目反复试 Home/上滑白等几十秒。
   */
  async function ensureScreenUnlocked(serial) {
    let st = await checkScreenPowerState(serial)
    if (!st.known) return { ok: true }
    if (st.screenOff || st.keyguardShowing) {
      if (st.screenOff) {
        await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '224'], 5000).catch(() => {})
        await sleepMs(450)
      }
      await runAdb(['-s', serial, 'shell', 'wm', 'dismiss-keyguard'], 5000).catch(() => {})
      await sleepMs(450)
      st = await checkScreenPowerState(serial)
    }
    if (st.keyguardShowing) {
      return {
        ok: false,
        screenLocked: true,
        screenWoken: !st.screenOff,
        error: '已自动点亮小米手机屏幕，但手机当前处于指纹/密码锁屏状态（安全限制无法绕过锁屏）。请顺手在手机或妙享桌面解锁一下，然后直接说「继续」即可！'
      }
    }
    return { ok: true }
  }

  async function ensureScreenSize(serial) {
    if (screenSizeLoadedFor === serial) return cachedScreenSize
    try {
      const sz = await runAdb(['-s', serial, 'shell', 'wm', 'size'], 5000)
      const sm = /(\d+)x(\d+)/.exec(sz.stdout)
      if (sm) {
        cachedScreenSize = { width: Number(sm[1]), height: Number(sm[2]) }
        screenSizeLoadedFor = serial
      }
    } catch { /* keep cached */ }
    return cachedScreenSize
  }

  async function readOcrSnapshot(serial, fgPackage = '', maxItems = MAX_SCREEN_ITEMS) {
    const tmpPng = path.join(os.tmpdir(), `dsh-phone-${process.pid}-${Date.now()}.png`)
    try {
      await runAdb(['-s', serial, 'shell', 'screencap', '-p', SCREEN_REMOTE_PATH], 8000)
      await runAdb(['-s', serial, 'pull', SCREEN_REMOTE_PATH, tmpPng], 8000)
      const lines = await runOcr(tmpPng)
      const data = buildOcrScreenData(lines, { fgPackage, maxItems })
      return {
        serial,
        screenSize: cachedScreenSize,
        ...data
      }
    } finally {
      try { if (fs.existsSync(tmpPng)) fs.unlinkSync(tmpPng) } catch { /* ignore */ }
    }
  }

  async function readScreenSnapshot(serial, { maxItems = MAX_SCREEN_ITEMS, preferOcr = false, skipOcr = false } = {}) {
    await ensureScreenSize(serial)

    if (preferOcr && !skipOcr && typeof runOcr === 'function') {
      try {
        const ocrSnap = await readOcrSnapshot(serial, '', maxItems)
        if (ocrSnap.items.length > 0) return ocrSnap
      } catch { /* fallback to xml */ }
    }

    let xmlParsed = null
    try {
      await runAdb(['-s', serial, 'shell', 'uiautomator', 'dump', UI_DUMP_REMOTE_PATH], 12_000)
      const catRes = await runAdb(['-s', serial, 'shell', 'cat', UI_DUMP_REMOTE_PATH], 8000)
      xmlParsed = parseUiHierarchyXml(catRes.stdout, maxItems)
    } catch {
      xmlParsed = parseUiHierarchyXml('', maxItems)
    }

    // 关键兼容：淘宝闪购（Themis 小程序容器）、微信小程序、WebView 等页面 XML 控件树为空或极少时，自动无缝切换本地中文 OCR（~350ms）
    if (!skipOcr && xmlParsed.items.length < 5 && typeof runOcr === 'function') {
      try {
        const ocrSnap = await readOcrSnapshot(serial, xmlParsed.fgPackage, maxItems)
        if (ocrSnap.items.length >= xmlParsed.items.length) return ocrSnap
      } catch { /* keep xmlParsed */ }
    }

    return {
      serial,
      screenSize: cachedScreenSize,
      ...xmlParsed
    }
  }

  function compactScreenView(snap) {
    return {
      source: snap.source || 'xml',
      fgPackage: snap.fgPackage,
      screenSize: snap.screenSize,
      checkoutDetected: snap.checkoutDetected,
      itemCount: snap.items.length,
      items: snap.items
    }
  }

  async function typeTextIntoFocused(serial, text, { clear = false, submit = true } = {}) {
    if (clear) {
      await runAdb(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_MOVE_END'], 4000).catch(() => {})
      await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '--longpress', 'KEYCODE_DEL', 'KEYCODE_DEL', 'KEYCODE_DEL', 'KEYCODE_DEL', 'KEYCODE_DEL', 'KEYCODE_DEL'], 4000).catch(() => {})
    }
    const hasNonAscii = /[^\x20-\x7E]/.test(text)
    if (hasNonAscii) {
      const clip = await setClipboard(text)
      try {
        await sleepMs(600)
        await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '279'], 5000)
        await sleepMs(350)
      } finally {
        if (clip && clip.ok) await restoreClipboard(clip.prev)
      }
    } else {
      const safeAscii = text.replace(/\s+/g, '%s').replace(/["'`$\\&|;<>()]/g, '')
      await runAdb(['-s', serial, 'shell', 'input', 'text', safeAscii], 5000)
      await sleepMs(250)
    }
    if (submit) {
      await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '66'], 5000)
    }
  }

  async function executeSingleStep(serial, step, cachedBeforeSnap = null) {
    const action = String(step?.action || '').trim().toLowerCase()
    if (!['open_app', 'tap', 'input_text', 'swipe', 'key', 'wait'].includes(action)) {
      return { ok: false, isError: true, error: `不支持的手机动作：${action}` }
    }

    if (action === 'open_app') {
      const rawApp = String(step?.app || '').trim()
      if (!rawApp) return { ok: false, isError: true, error: 'open_app 缺少 app 参数' }
      const pkg = APP_PACKAGE_ALIASES[rawApp] || APP_PACKAGE_ALIASES[rawApp.toLowerCase()] || rawApp
      if (!/^[a-zA-Z0-9_.]+$/.test(pkg)) {
        return { ok: false, isError: true, error: `未知的 App 名称或包名：${rawApp}` }
      }
      await runAdb(['-s', serial, 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1'], 10_000)
      await sleepMs(step?.waitMs ?? 1800)
      return { ok: true, action, app: rawApp, package: pkg }
    }

    if (action === 'tap') {
      const targetText = String(step?.text || '').trim()
      let tx = Number.isFinite(Number(step?.x)) ? Math.round(Number(step.x)) : null
      let ty = Number.isFinite(Number(step?.y)) ? Math.round(Number(step.y)) : null

      if (targetText) {
        const directGuard = checkPaymentSafetyGuard({ text: targetText })
        if (directGuard.blocked) {
          return { ok: false, isError: true, blockedBySafetyGuard: true, error: directGuard.reason }
        }
      }

      const beforeSnap = cachedBeforeSnap || await readScreenSnapshot(serial)
      if (targetText) {
        const node = findNodeByText(beforeSnap, targetText)
        if (!node) {
          return {
            ok: false,
            isError: true,
            error: `当前屏幕未找到包含「${targetText}」的元素，请根据返回的 screen 列表核对文案或坐标。`,
            beforeSnap
          }
        }
        tx = node.bounds.cx
        ty = node.bounds.cy
      }

      if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
        return { ok: false, isError: true, error: 'tap 需要提供 text 或有效坐标 x / y' }
      }

      const coordGuard = checkPaymentSafetyGuard({ text: targetText, x: tx, y: ty, allNodes: beforeSnap.allNodes })
      if (coordGuard.blocked) {
        return { ok: false, isError: true, blockedBySafetyGuard: true, error: coordGuard.reason, beforeSnap }
      }

      await runAdb(['-s', serial, 'shell', 'input', 'tap', String(tx), String(ty)], 6000)
      await sleepMs(step?.waitMs ?? 1000)
      return { ok: true, action, tapped: { x: tx, y: ty, ...(targetText ? { text: targetText } : {}) } }
    }

    if (action === 'input_text') {
      const text = String(step?.text || '').trim()
      if (!text) return { ok: false, isError: true, error: 'input_text 缺少 text 内容' }
      const tx = Number.isFinite(Number(step?.x)) ? Math.round(Number(step.x)) : null
      const ty = Number.isFinite(Number(step?.y)) ? Math.round(Number(step.y)) : null
      if (Number.isFinite(tx) && Number.isFinite(ty)) {
        await runAdb(['-s', serial, 'shell', 'input', 'tap', String(tx), String(ty)], 6000)
        await sleepMs(550)
      }
      await typeTextIntoFocused(serial, text, { clear: Boolean(step?.clear), submit: step?.submit !== false })
      await sleepMs(step?.waitMs ?? 1400)
      return { ok: true, action, text, submitted: step?.submit !== false }
    }

    if (action === 'swipe') {
      await ensureScreenSize(serial)
      const dir = String(step?.direction || 'up').trim().toLowerCase()
      const w = cachedScreenSize.width || 1200
      const h = cachedScreenSize.height || 2670
      let x1 = Math.round(w * 0.5)
      let y1 = Math.round(h * 0.72)
      let x2 = Math.round(w * 0.5)
      let y2 = Math.round(h * 0.28)
      if (dir === 'down') {
        y1 = Math.round(h * 0.30)
        y2 = Math.round(h * 0.75)
      } else if (dir === 'left') {
        x1 = Math.round(w * 0.80)
        y1 = Math.round(h * 0.50)
        x2 = Math.round(w * 0.20)
        y2 = Math.round(h * 0.50)
      } else if (dir === 'right') {
        x1 = Math.round(w * 0.20)
        y1 = Math.round(h * 0.50)
        x2 = Math.round(w * 0.80)
        y2 = Math.round(h * 0.50)
      }
      await runAdb(['-s', serial, 'shell', 'input', 'swipe', String(x1), String(y1), String(x2), String(y2), '300'], 6000)
      await sleepMs(step?.waitMs ?? 800)
      return { ok: true, action, direction: dir }
    }

    if (action === 'key') {
      const k = String(step?.key || '').trim().toLowerCase()
      const keyMap = {
        back: 'KEYCODE_BACK',
        home: 'KEYCODE_HOME',
        enter: 'KEYCODE_ENTER',
        recent: 'KEYCODE_APP_SWITCH',
        wake: '224'
      }
      const code = keyMap[k]
      if (!code) return { ok: false, isError: true, error: `不支持的按键：${k}` }
      await runAdb(['-s', serial, 'shell', 'input', 'keyevent', code], 5000)
      await sleepMs(step?.waitMs ?? 800)
      return { ok: true, action, key: k }
    }

    await sleepMs(step?.waitMs ?? 1200)
    return { ok: true, action }
  }

  /**
   * 高频外卖快捷直达宏（1 次工具调用跑完 3–4 步固定前缀导航，只在最后读 1 次屏幕，提速 3–4 倍）：
   * - taobao_shangou_search：直达淘宝闪购搜索结果页（首选！）
   * - taobao_shangou_open：直达淘宝闪购首页
   * - meituan_search：直达美团外卖搜索结果页
   * - meituan_orders：直达美团外卖历史订单页（准备再来一单）
   */
  async function executePreset(serial, presetName, text = '') {
    const preset = String(presetName || '').trim().toLowerCase()
    const keyword = String(text || '').trim()
    await ensureScreenSize(serial)

    if (preset === 'taobao_shangou_open' || preset === 'taobao_shangou_search') {
      if (preset === 'taobao_shangou_search' && !keyword) {
        return { ok: false, isError: true, error: 'taobao_shangou_search 缺少搜索关键词 text（如店名或菜名）' }
      }
      const trace = []
      await runAdb(['-s', serial, 'shell', 'monkey', '-p', 'com.taobao.taobao', '-c', 'android.intent.category.LAUNCHER', '1'], 10_000)
      await sleepMs(1400)
      trace.push('open:com.taobao.taobao')

      // 中间导航步用纯 XML 快探（skipOcr=true，避免无谓多跑 OCR）
      let snap = await readScreenSnapshot(serial, { skipOcr: true })
      const w = cachedScreenSize.width || 1200
      const h = cachedScreenSize.height || 2670

      // 若当前停在 Themis 闪购子页（XML 节点极少），按 1 次返回回到淘宝首页/闪购顶栏
      if (snap.items.length < 5) {
        await runAdb(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], 5000)
        await sleepMs(900)
        trace.push('back_to_home')
        snap = await readScreenSnapshot(serial, { skipOcr: true })
      }

      const sgSelected = findNodeByText(snap, '闪购,已选中')
      if (!sgSelected) {
        let sgTab = findNodeByText(snap, '闪购')
        if (!sgTab) {
          const homeBtn = findNodeByText(snap, '首页')
          if (homeBtn) {
            await runAdb(['-s', serial, 'shell', 'input', 'tap', String(homeBtn.bounds.cx), String(homeBtn.bounds.cy)], 5000)
          } else {
            await runAdb(['-s', serial, 'shell', 'input', 'keyevent', 'KEYCODE_BACK'], 5000)
          }
          await sleepMs(900)
          snap = await readScreenSnapshot(serial, { skipOcr: true })
          sgTab = findNodeByText(snap, '闪购')
        }
        if (sgTab) {
          await runAdb(['-s', serial, 'shell', 'input', 'tap', String(sgTab.bounds.cx), String(sgTab.bounds.cy)], 5000)
          await sleepMs(1200)
          trace.push('tap:闪购')
          snap = await readScreenSnapshot(serial, { skipOcr: true })
        }
      }

      if (preset === 'taobao_shangou_open') {
        const ocrFinal = await readScreenSnapshot(serial, { preferOcr: true })
        return { ok: true, action: 'preset', preset, trace, screen: compactScreenView(ocrFinal) }
      }

      // 精准点搜索输入框左侧主体（严禁误点右侧「搜索」提交按钮！）
      const searchBarNode = findNodeByText(snap, '搜索栏')
      let sx = searchBarNode ? searchBarNode.bounds.cx : Math.round(w * 0.46)
      let sy = searchBarNode ? searchBarNode.bounds.cy : Math.round(h * 0.122)
      if (!searchBarNode) {
        const searchBtn = findNodeByText(snap, '搜索')
        if (searchBtn) {
          sx = Math.round(w * 0.42)
          sy = searchBtn.bounds.cy
        }
      }
      // 并行优化：在点击「搜索栏」跳转搜索页之前先写剪贴板，让小米互联剪贴板同步与页面动画并行完成（既快又稳）
      const hasNonAscii = /[^\x20-\x7E]/.test(keyword)
      const clip = hasNonAscii ? await setClipboard(keyword) : null
      try {
        await runAdb(['-s', serial, 'shell', 'input', 'tap', String(sx), String(sy)], 5000)
        await sleepMs(1250)
        trace.push(`tap_search:(${sx},${sy})`)
        if (hasNonAscii) {
          await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '279'], 5000)
          await sleepMs(400)
        } else {
          const safeAscii = keyword.replace(/\s+/g, '%s').replace(/["'`$\\&|;<>()]/g, '')
          await runAdb(['-s', serial, 'shell', 'input', 'text', safeAscii], 5000)
          await sleepMs(300)
        }
        await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '66'], 5000)
      } finally {
        if (clip && clip.ok) await restoreClipboard(clip.prev)
      }
      trace.push(`search:${keyword}`)
      await sleepMs(2200)
      // 淘宝闪购结果页为 Themis 容器，最后一次直接走本地 WinRT 中文 OCR（~350ms）返回店铺与价格坐标！
      const resultSnap = await readScreenSnapshot(serial, { preferOcr: true })
      return { ok: true, action: 'preset', preset, keyword, trace, screen: compactScreenView(resultSnap) }
    }

    if (preset === 'meituan_search' || preset === 'meituan_orders') {
      if (preset === 'meituan_search' && !keyword) {
        return { ok: false, isError: true, error: 'meituan_search 缺少搜索关键词 text' }
      }
      const trace = []
      await runAdb(['-s', serial, 'shell', 'monkey', '-p', 'com.sankuai.meituan', '-c', 'android.intent.category.LAUNCHER', '1'], 10_000)
      await sleepMs(1800)
      trace.push('open:com.sankuai.meituan')

      let snap = await readScreenSnapshot(serial)
      const alreadyInWaimai = Boolean(findNodeByText(snap, '外卖首页') || findNodeByText(snap, '神券'))
      if (!alreadyInWaimai) {
        const wmBtn = findNodeByText(snap, '外卖')
        if (wmBtn) {
          await runAdb(['-s', serial, 'shell', 'input', 'tap', String(wmBtn.bounds.cx), String(wmBtn.bounds.cy)], 5000)
          await sleepMs(1800)
          trace.push('tap:外卖')
          snap = await readScreenSnapshot(serial)
        }
      }

      if (preset === 'meituan_orders') {
        const orderTab = findNodeByText(snap, '订单')
        if (orderTab) {
          await runAdb(['-s', serial, 'shell', 'input', 'tap', String(orderTab.bounds.cx), String(orderTab.bounds.cy)], 5000)
          await sleepMs(1600)
          trace.push('tap:订单')
        }
        const finalSnap = await readScreenSnapshot(serial)
        return { ok: true, action: 'preset', preset, trace, screen: compactScreenView(finalSnap) }
      }

      const searchNode = findNodeByText(snap, '搜索框') || snap.allNodes.find((n) => n.rid === 'homepage_search_icon' || n.rid === 'search_edit_text')
      const sx = searchNode ? searchNode.bounds.cx : Math.round((cachedScreenSize.width || 1200) * 0.42)
      const sy = searchNode ? searchNode.bounds.cy : Math.round((cachedScreenSize.height || 2670) * 0.166)
      const mtNonAscii = /[^\x20-\x7E]/.test(keyword)
      const mtClip = mtNonAscii ? await setClipboard(keyword) : null
      try {
        await runAdb(['-s', serial, 'shell', 'input', 'tap', String(sx), String(sy)], 5000)
        await sleepMs(1150)
        trace.push(`tap_search:(${sx},${sy})`)
        if (mtNonAscii) {
          await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '279'], 5000)
          await sleepMs(400)
        } else {
          const safeAscii = keyword.replace(/\s+/g, '%s').replace(/["'`$\\&|;<>()]/g, '')
          await runAdb(['-s', serial, 'shell', 'input', 'text', safeAscii], 5000)
          await sleepMs(300)
        }
        await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '66'], 5000)
      } finally {
        if (mtClip && mtClip.ok) await restoreClipboard(mtClip.prev)
      }
      trace.push(`search:${keyword}`)
      await sleepMs(1800)
      const finalSnap = await readScreenSnapshot(serial)
      return { ok: true, action: 'preset', preset, keyword, trace, screen: compactScreenView(finalSnap) }
    }

    return { ok: false, isError: true, error: `未知的快捷宏 preset：${presetName}` }
  }

  const statusTool = {
    name: 'phone_status',
    description:
      '检查或重连小米手机无线 ADB 状态（自动通过 mDNS 发现最新端口并重连），也可传入 endpoint 手动连接或传入 pairEndpoint + pairCode 完成首次无线配对。',
    parameters: {
      type: 'object',
      properties: {
        endpoint: { type: 'string', description: '可选：手动指定手机无线调试 IP:端口（如 192.168.31.229:43135）' },
        pairEndpoint: { type: 'string', description: '可选：首次配对时的配对 IP:端口' },
        pairCode: { type: 'string', description: '可选：首次配对时的 6 位配对码' }
      }
    },
    async execute(args) {
      const pairEp = String(args?.pairEndpoint || '').trim()
      const pairCode = String(args?.pairCode || '').trim()
      if (pairEp && pairCode) {
        const pr = await runAdb(['pair', pairEp, pairCode], 10_000)
        const msg = `${pr.stdout} ${pr.stderr}`.trim()
        if (!/successfully paired/i.test(msg)) {
          return { ok: false, isError: true, error: `配对失败：${msg}` }
        }
      }
      try {
        const dev = await ensureDeviceSerial(String(args?.endpoint || '').trim())
        return {
          ok: true,
          connected: true,
          serial: dev.serial,
          model: dev.model || 'Xiaomi',
          adbPath: adbBin
        }
      } catch (err) {
        return {
          ok: false,
          connected: false,
          error: String((err && err.message) || err)
        }
      }
    }
  }

  const inspectTool = {
    name: 'phone_inspect',
    description:
      '读取当前小米手机屏幕的前台 App 与紧凑可交互元素列表（含按钮文案、坐标 x/y 与 checkoutDetected）。原生 App 自动读 XML 树，淘宝闪购等 Themis/WebView 页面自动走 350ms 本地中文 OCR；也可传 preferOcr=true 强制 OCR 读图。',
    parameters: {
      type: 'object',
      properties: {
        maxItems: { type: 'integer', description: '最多返回屏幕元素数量，默认 60，最大 90' },
        preferOcr: { type: 'boolean', description: '可选：设为 true 时优先用本地中文 OCR 读取屏幕文字与坐标' }
      }
    },
    async execute(args) {
      try {
        const dev = await ensureDeviceSerial()
        const unlockCheck = await ensureScreenUnlocked(dev.serial)
        if (!unlockCheck.ok) {
          return {
            ok: false,
            isError: true,
            screenLocked: true,
            device: dev.serial,
            error: unlockCheck.error
          }
        }
        const maxItems = Math.max(10, Math.min(90, Number(args?.maxItems) || MAX_SCREEN_ITEMS))
        const snap = await readScreenSnapshot(dev.serial, { maxItems, preferOcr: Boolean(args?.preferOcr) })
        return {
          ok: true,
          device: dev.serial,
          ...compactScreenView(snap)
        }
      } catch (err) {
        return {
          ok: false,
          isError: true,
          error: String((err && err.message) || err)
        }
      }
    }
  }

  const actionTool = {
    name: 'phone_action',
    description: [
      '在已连接的小米手机上执行安全操作并返回最新屏幕元素列表（不抢电脑鼠键，用户可在妙享桌面实时监看）。',
      '【提速首选 action="preset"】1 次调用一步直达外卖目标页（省掉 3-4 轮模型思考）：',
      '  - preset="taobao_shangou_search" + text="店名/菜名"（默认首选：1 步直达淘宝闪购搜索结果页，自动 OCR 读出店铺与价格坐标）',
      '  - preset="taobao_shangou_open"（直达淘宝闪购首页）',
      '  - preset="meituan_search" + text="店名/菜名"（1 步直达美团外卖搜索结果页）',
      '  - preset="meituan_orders"（1 步直达美团外卖订单页准备「再来一单」）',
      '【其他动作】action="batch"（传 steps 数组最多 6 步连续执行，仅末步返回屏幕）、open_app、tap（按 text 或 x/y）、input_text（中文自动借共享剪贴板粘贴）、swipe（up/down/left/right）、key（back/home/enter）、wait。',
      '【硬性支付安全红线】自动拦截一切「提交订单 / 立即支付 / 确认付款 / 免密支付」按钮，最多停在「去结算」后的确认订单页由用户手动付款！'
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['preset', 'batch', 'open_app', 'tap', 'input_text', 'swipe', 'key', 'wait'],
          description: '动作类型（点外卖第一步优先用 preset！）'
        },
        preset: {
          type: 'string',
          enum: ['taobao_shangou_search', 'taobao_shangou_open', 'meituan_search', 'meituan_orders'],
          description: '仅 action=preset 时必填：快捷直达宏名称'
        },
        steps: {
          type: 'array',
          description: '仅 action=batch 时必填：连续执行的子动作数组（最多 6 步），每项同单步参数',
          items: { type: 'object' }
        },
        app: { type: 'string', description: 'action=open_app 时必填：App 名称（淘宝/美团/京东等）或包名' },
        text: { type: 'string', description: 'preset 搜索词 / tap 按钮文案 / input_text 输入内容' },
        x: { type: 'integer', description: '可选：横坐标 x' },
        y: { type: 'integer', description: '可选：纵坐标 y' },
        clear: { type: 'boolean', description: 'action=input_text 时是否先清空原内容，默认 false' },
        submit: { type: 'boolean', description: 'action=input_text 时输入后是否回车提交，默认 true' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'action=swipe 方向' },
        key: { type: 'string', enum: ['back', 'home', 'enter', 'recent', 'wake'], description: 'action=key 按键名（wake 可点亮屏幕）' },
        waitMs: { type: 'integer', description: '执行后等待刷新毫秒数' },
        preferOcr: { type: 'boolean', description: '可选：返回屏幕时强制优先走本地中文 OCR' },
        returnScreen: { type: 'boolean', description: '是否在末步自动读取最新屏幕返回，默认 true' }
      },
      required: ['action']
    },
    async execute(args) {
      const action = String(args?.action || '').trim().toLowerCase()
      if (!['preset', 'batch', 'open_app', 'tap', 'input_text', 'swipe', 'key', 'wait'].includes(action)) {
        return { ok: false, isError: true, error: `不支持的手机动作：${action}` }
      }

      let dev
      try {
        dev = await ensureDeviceSerial()
      } catch (err) {
        return { ok: false, isError: true, error: String((err && err.message) || err) }
      }
      const serial = dev.serial
      const returnScreen = args?.returnScreen !== false
      const preferOcr = Boolean(args?.preferOcr)

      // 除显式 key=wake / wait 外，先自动点亮息屏并秒判是否锁屏，防止在息屏/锁屏上盲操空转
      if (!(action === 'key' && String(args?.key || '').trim().toLowerCase() === 'wake') && action !== 'wait') {
        const unlockCheck = await ensureScreenUnlocked(serial)
        if (!unlockCheck.ok) {
          return {
            ok: false,
            isError: true,
            screenLocked: true,
            error: unlockCheck.error
          }
        }
      }

      try {
        if (action === 'preset') {
          return await executePreset(serial, args?.preset, args?.text)
        }

        if (action === 'batch') {
          const steps = Array.isArray(args?.steps) ? args.steps.slice(0, 6) : []
          if (!steps.length) return { ok: false, isError: true, error: 'batch 缺少 steps 数组' }
          const results = []
          for (let idx = 0; idx < steps.length; idx++) {
            const r = await executeSingleStep(serial, steps[idx])
            results.push({ step: idx + 1, ok: r.ok, action: r.action || steps[idx]?.action, ...(r.tapped ? { tapped: r.tapped } : {}), ...(r.error ? { error: r.error } : {}) })
            if (!r.ok) {
              const errScreen = r.beforeSnap ? compactScreenView(r.beforeSnap) : compactScreenView(await readScreenSnapshot(serial, { preferOcr }))
              return {
                ok: false,
                isError: true,
                ...(r.blockedBySafetyGuard ? { blockedBySafetyGuard: true } : {}),
                error: r.error,
                completedSteps: results,
                screen: errScreen
              }
            }
          }
          const screen = returnScreen ? compactScreenView(await readScreenSnapshot(serial, { preferOcr })) : undefined
          return { ok: true, action: 'batch', stepsCount: results.length, results, ...(screen ? { screen } : {}) }
        }

        const single = await executeSingleStep(serial, args)
        if (!single.ok) {
          const errScreen = single.beforeSnap
            ? compactScreenView(single.beforeSnap)
            : (returnScreen ? compactScreenView(await readScreenSnapshot(serial, { preferOcr })) : undefined)
          return {
            ok: false,
            isError: true,
            ...(single.blockedBySafetyGuard ? { blockedBySafetyGuard: true } : {}),
            error: single.error,
            ...(errScreen ? { screen: errScreen } : {})
          }
        }
        const screen = returnScreen ? compactScreenView(await readScreenSnapshot(serial, { preferOcr })) : undefined
        return { ...single, ...(screen ? { screen } : {}) }
      } catch (err) {
        return {
          ok: false,
          isError: true,
          error: `手机操作失败：${String((err && err.message) || err)}`
        }
      }
    }
  }

  return [statusTool, inspectTool, actionTool]
}
