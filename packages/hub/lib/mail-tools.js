import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

const DEFAULT_TIMEOUT_MS = 18_000
const MAX_BODY_CHARS = 6000

export const MAIL_PROVIDER_PRESETS = Object.freeze([
  {
    id: 'qq',
    label: 'QQ / Foxmail 邮箱',
    domains: ['qq.com', 'foxmail.com'],
    imapHost: 'imap.qq.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.qq.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: '需在 QQ 邮箱网页版 → 设置 → 账号 → 开启 IMAP/SMTP 服务并生成 16 位授权码'
  },
  {
    id: '163',
    label: '网易 163 邮箱',
    domains: ['163.com'],
    imapHost: 'imap.163.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.163.com',
    smtpPort: 465,
    smtpSecure: true,
    needImapId: true,
    hint: '需在 163 邮箱网页版 → 设置 → POP3/SMTP/IMAP → 开启 IMAP/SMTP 并生成授权密码'
  },
  {
    id: '126',
    label: '网易 126 / yeah 邮箱',
    domains: ['126.com', 'yeah.net'],
    imapHost: 'imap.126.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.126.com',
    smtpPort: 465,
    smtpSecure: true,
    needImapId: true,
    hint: '需在网页版设置中开启 IMAP/SMTP 服务并使用授权码'
  },
  {
    id: 'gmail',
    label: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imapHost: 'imap.gmail.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.gmail.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: '需在 Google 账号开启两步验证后生成「应用专用密码」'
  },
  {
    id: 'outlook',
    label: 'Outlook / Hotmail',
    domains: ['outlook.com', 'hotmail.com', 'live.com'],
    imapHost: 'outlook.office365.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.office365.com',
    smtpPort: 587,
    smtpSecure: false,
    smtpStartTls: true,
    hint: 'Microsoft 个人/企业邮箱（SMTP 走 587 STARTTLS）'
  },
  {
    id: 'aliyun',
    label: '阿里云邮箱',
    domains: ['aliyun.com'],
    imapHost: 'imap.aliyun.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.aliyun.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: '阿里云个人邮箱（IMAP 993 / SMTP 465 SSL）'
  },
  {
    id: 'exmail-qq',
    label: '腾讯企业邮',
    domains: [],
    imapHost: 'imap.exmail.qq.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.exmail.qq.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: '腾讯企业邮箱（需在企业邮设置中开启安全登录并生成客户端专用密码）'
  },
  {
    id: 'qiye-aliyun',
    label: '阿里企业邮',
    domains: [],
    imapHost: 'imap.qiye.aliyun.com',
    imapPort: 993,
    imapSecure: true,
    smtpHost: 'smtp.qiye.aliyun.com',
    smtpPort: 465,
    smtpSecure: true,
    hint: '阿里企业邮箱（IMAP 993 / SMTP 465 SSL）'
  }
])

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function getMailConfigFile(customConfigFile = '') {
  if (customConfigFile) return customConfigFile
  return path.join(getDshHome(), 'agent-cockpit', 'mail-config.json')
}

export function detectMailPreset(email = '') {
  const clean = String(email || '').trim().toLowerCase()
  const at = clean.lastIndexOf('@')
  if (at <= 0) return null
  const domain = clean.slice(at + 1)
  if (domain === 'yeah.net') {
    return {
      id: 'yeah',
      label: '网易 yeah 邮箱',
      imapHost: 'imap.yeah.net',
      imapPort: 993,
      imapSecure: true,
      smtpHost: 'smtp.yeah.net',
      smtpPort: 465,
      smtpSecure: true,
      needImapId: true
    }
  }
  return MAIL_PROVIDER_PRESETS.find((p) => p.domains.includes(domain)) || null
}

function sanitizeAccountId(raw, fallbackEmail = '') {
  const base = String(raw || fallbackEmail || '').trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, '_')
  return base.slice(0, 64) || `mail_${Date.now().toString(36)}`
}

export function readMailConfig(configFile = '') {
  const file = getMailConfigFile(configFile)
  try {
    if (!fs.existsSync(file)) return { version: 1, defaultAccountId: '', accounts: [] }
    const text = fs.readFileSync(file, 'utf8')
    const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    const parsed = JSON.parse(clean)
    const accounts = Array.isArray(parsed && parsed.accounts) ? parsed.accounts : []
    const defaultAccountId = String((parsed && parsed.defaultAccountId) || (accounts[0] && accounts[0].id) || '')
    return { version: 1, defaultAccountId, accounts }
  } catch {
    return { version: 1, defaultAccountId: '', accounts: [] }
  }
}

export function writeMailConfig(doc, configFile = '') {
  const file = getMailConfigFile(configFile)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, file)
  return file
}

export function maskMailConfig(doc) {
  const accounts = (Array.isArray(doc && doc.accounts) ? doc.accounts : []).map((a) => ({
    id: a.id,
    label: a.label || a.email,
    email: a.email,
    displayName: a.displayName || '',
    imapHost: a.imapHost || '',
    imapPort: Number(a.imapPort) || 993,
    imapSecure: a.imapSecure !== false,
    smtpHost: a.smtpHost || '',
    smtpPort: Number(a.smtpPort) || 465,
    smtpSecure: a.smtpSecure !== false,
    smtpStartTls: Boolean(a.smtpStartTls),
    hasAuthCode: Boolean(a.authCode),
    isDefault: a.id === doc.defaultAccountId
  }))
  return {
    configured: accounts.length > 0,
    defaultAccountId: doc.defaultAccountId || (accounts[0] ? accounts[0].id : ''),
    accounts,
    presets: MAIL_PROVIDER_PRESETS
  }
}

export function upsertMailAccount(payload = {}, configFile = '') {
  const doc = readMailConfig(configFile)
  if (payload && payload.deleteId) {
    const delId = String(payload.deleteId).trim()
    doc.accounts = doc.accounts.filter((a) => a.id !== delId)
    if (doc.defaultAccountId === delId) {
      doc.defaultAccountId = doc.accounts[0] ? doc.accounts[0].id : ''
    }
    writeMailConfig(doc, configFile)
    return maskMailConfig(doc)
  }

  const email = String(payload.email || '').trim()
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('请填写合法的邮箱地址')
  }
  const id = sanitizeAccountId(payload.id, email)
  const existing = doc.accounts.find((a) => a.id === id || a.email.toLowerCase() === email.toLowerCase()) || null
  const preset = payload.presetId
    ? MAIL_PROVIDER_PRESETS.find((p) => p.id === payload.presetId)
    : detectMailPreset(email)

  const authCode = String(payload.authCode || payload.password || '').trim() || (existing && existing.authCode) || ''
  if (!authCode) {
    throw new Error('请填写邮箱授权码 / 应用专用密码')
  }

  const imapHost = String(payload.imapHost || (existing && existing.imapHost) || (preset && preset.imapHost) || '').trim()
  const smtpHost = String(payload.smtpHost || (existing && existing.smtpHost) || (preset && preset.smtpHost) || '').trim()
  if (!imapHost || !smtpHost) {
    throw new Error('未能根据域名自动识别 IMAP/SMTP 服务器，请手动填写 imapHost 与 smtpHost（或选择预设服务商）')
  }

  const imapPort = Number(payload.imapPort || (existing && existing.imapPort) || (preset && preset.imapPort) || 993)
  const smtpPort = Number(payload.smtpPort || (existing && existing.smtpPort) || (preset && preset.smtpPort) || 465)
  const imapSecure = payload.imapSecure !== undefined
    ? Boolean(payload.imapSecure)
    : (preset ? preset.imapSecure !== false : imapPort === 993)
  const smtpSecure = payload.smtpSecure !== undefined
    ? Boolean(payload.smtpSecure)
    : (preset ? preset.smtpSecure !== false : smtpPort === 465)
  const smtpStartTls = payload.smtpStartTls !== undefined
    ? Boolean(payload.smtpStartTls)
    : Boolean(preset && preset.smtpStartTls) || (!smtpSecure && smtpPort === 587)
  const needImapId = Boolean(preset && preset.needImapId) || /(?:163|126|yeah)\.(?:com|net)$/i.test(imapHost)

  const account = {
    id: existing ? existing.id : id,
    label: String(payload.label || (existing && existing.label) || email).trim().slice(0, 48),
    email,
    displayName: String(payload.displayName !== undefined ? payload.displayName : ((existing && existing.displayName) || '')).trim().slice(0, 48),
    authCode,
    imapHost,
    imapPort,
    imapSecure,
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpStartTls,
    needImapId,
    updatedAt: Date.now()
  }

  const rest = doc.accounts.filter((a) => a.id !== account.id)
  doc.accounts = [account, ...rest]
  if (payload.setDefault || !doc.defaultAccountId || doc.accounts.length === 1) {
    doc.defaultAccountId = account.id
  }
  writeMailConfig(doc, configFile)
  return maskMailConfig(doc)
}

export function resolveMailAccount(accountSelector = '', configFile = '') {
  const doc = readMailConfig(configFile)
  if (!doc.accounts.length) return null
  const q = String(accountSelector || '').trim().toLowerCase()
  if (q) {
    const hit = doc.accounts.find((a) =>
      a.id.toLowerCase() === q
      || a.email.toLowerCase() === q
      || String(a.label || '').toLowerCase() === q
      || a.email.toLowerCase().includes(q)
      || String(a.label || '').toLowerCase().includes(q)
    )
    if (hit) return hit
  }
  return doc.accounts.find((a) => a.id === doc.defaultAccountId) || doc.accounts[0]
}

/* ======================== MIME / 字符集 / 编码解析 ======================== */

function decodeBytesWithCharset(buf, rawCharset = 'utf-8') {
  const cs = String(rawCharset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '')
  const map = {
    utf8: 'utf-8',
    'utf-8': 'utf-8',
    gb2312: 'gb18030',
    gbk: 'gb18030',
    gb18030: 'gb18030',
    'iso-8859-1': 'windows-1252',
    latin1: 'windows-1252',
    big5: 'big5'
  }
  const target = map[cs] || cs || 'utf-8'
  try {
    return new TextDecoder(target, { fatal: false }).decode(buf)
  } catch {
    return Buffer.from(buf).toString('utf8')
  }
}

export function decodeQuotedPrintableToBuffer(str) {
  const cleaned = String(str || '').replace(/=\r?\n/g, '')
  const bytes = []
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === '=' && i + 2 < cleaned.length && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      bytes.push(parseInt(cleaned.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(cleaned.charCodeAt(i) & 0xff)
    }
  }
  return Buffer.from(bytes)
}

export function decodeMimeWords(raw) {
  const unfolded = String(raw || '').replace(/\r?\n[ \t]+/g, ' ')
  // 相邻的编码词之间空白按 RFC 2047 忽略
  const joined = unfolded.replace(/\?=\s+=\?/g, '?==?')
  return joined.replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_full, charset, enc, text) => {
    try {
      const mode = enc.toUpperCase()
      const buf = mode === 'B'
        ? Buffer.from(text.replace(/\s+/g, ''), 'base64')
        : decodeQuotedPrintableToBuffer(text.replace(/_/g, ' '))
      return decodeBytesWithCharset(buf, charset)
    } catch {
      return text
    }
  })
}

const IMAP_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function formatImapSinceDate(daysAgo = 30, nowMs = Date.now()) {
  const d = new Date(nowMs - Math.max(1, Number(daysAgo) || 30) * 86400_000)
  return `${pad2(d.getDate())}-${IMAP_MONTHS[d.getMonth()]}-${d.getFullYear()}`
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

function parseEmailTimestamp(dateStr, internalDateStr) {
  const candidates = [internalDateStr, dateStr]
  for (const raw of candidates) {
    if (!raw) continue
    // IMAP INTERNALDATE 格式：31-Dec-2026 08:00:00 +0800 -> 转 31 Dec 2026 ...
    const norm = String(raw).trim().replace(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})\b/, '$1 $2 $3')
    const ms = Date.parse(norm)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return 0
}

function decodeHeaderRawBuffer(rawBufOrStr) {
  if (Buffer.isBuffer(rawBufOrStr)) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(rawBufOrStr)
    } catch {
      return decodeBytesWithCharset(rawBufOrStr, 'gb18030')
    }
  }
  const s = String(rawBufOrStr || '')
  if (/[^\x00-\x7F]/.test(s)) {
    const rawBytes = Buffer.from(s, 'latin1')
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
    } catch {
      return decodeBytesWithCharset(rawBytes, 'gb18030')
    }
  }
  return s
}

export function parseRawHeaders(rawHeaderBlock) {
  const decodedBlock = decodeHeaderRawBuffer(rawHeaderBlock)
  const unfolded = decodedBlock.replace(/\r?\n([ \t]+)/g, ' ')
  const headers = {}
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim().toLowerCase()
    const val = decodeMimeWords(line.slice(idx + 1).trim())
    if (!headers[key]) headers[key] = val
    else headers[key] = `${headers[key]}, ${val}`
  }
  return headers
}

function stripHtmlToText(html) {
  let s = String(html || '')
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ')
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(?:p|div|li|tr|h[1-6])>/gi, '\n')
  s = s.replace(/<[^>]+>/g, ' ')
  s = s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n) || 32))
  return s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/[ \t]{2,}/g, ' ').trim()
}

function parseMimeParam(headerVal, paramName) {
  const re = new RegExp(`${paramName}\\s*=\\s*(?:"([^"]+)"|'([^']+)'|([^;\\s]+))`, 'i')
  const m = re.exec(String(headerVal || ''))
  return m ? decodeMimeWords(m[1] || m[2] || m[3] || '') : ''
}

export function parseMimeMessage(rawMessage) {
  const raw = String(rawMessage || '')
  const splitIdx = raw.search(/\r?\n\r?\n/)
  const headerText = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw
  const bodyRaw = splitIdx >= 0 ? raw.slice(splitIdx).replace(/^\r?\n\r?\n/, '') : ''
  const headers = parseRawHeaders(headerText)

  let plainText = ''
  let htmlText = ''
  const attachments = []

  function walkPart(partHeaders, partBody, depth = 0) {
    if (depth > 6) return
    const ct = String(partHeaders['content-type'] || 'text/plain; charset=utf-8')
    const ctLow = ct.toLowerCase()
    const disp = String(partHeaders['content-disposition'] || '')
    const enc = String(partHeaders['content-transfer-encoding'] || '').trim().toLowerCase()

    if (ctLow.startsWith('multipart/')) {
      const boundary = parseMimeParam(ct, 'boundary')
      if (!boundary) return
      const segments = partBody.split(`--${boundary}`)
      for (const seg of segments) {
        const trimmed = seg.trim()
        if (!trimmed || trimmed === '--' || trimmed.startsWith('--')) continue
        const sIdx = seg.search(/\r?\n\r?\n/)
        if (sIdx < 0) continue
        const subHdr = parseRawHeaders(seg.slice(0, sIdx).replace(/^\r?\n/, ''))
        const subBody = seg.slice(sIdx).replace(/^\r?\n\r?\n/, '').replace(/\r?\n$/, '')
        walkPart(subHdr, subBody, depth + 1)
      }
      return
    }

    const filename = parseMimeParam(disp, 'filename') || parseMimeParam(ct, 'name')
    if (filename || disp.toLowerCase().includes('attachment')) {
      attachments.push({
        filename: filename || '未命名附件',
        contentType: ct.split(';')[0].trim(),
        sizeEstimate: enc === 'base64' ? Math.round(partBody.replace(/\s+/g, '').length * 0.75) : Buffer.byteLength(partBody, 'utf8')
      })
      return
    }

    const charset = parseMimeParam(ct, 'charset') || 'utf-8'
    let decoded = ''
    if (enc === 'base64') {
      decoded = decodeBytesWithCharset(Buffer.from(partBody.replace(/\s+/g, ''), 'base64'), charset)
    } else if (enc === 'quoted-printable') {
      decoded = decodeBytesWithCharset(decodeQuotedPrintableToBuffer(partBody), charset)
    } else {
      decoded = decodeBytesWithCharset(Buffer.from(partBody, 'binary'), charset)
    }

    if (ctLow.startsWith('text/plain') && !plainText) {
      plainText = decoded.trim()
    } else if (ctLow.startsWith('text/html') && !htmlText) {
      htmlText = decoded.trim()
    }
  }

  walkPart(headers, bodyRaw, 0)
  const fullText = plainText || (htmlText ? stripHtmlToText(htmlText) : '')
  const truncated = fullText.length > MAX_BODY_CHARS
  return {
    from: headers.from || '',
    to: headers.to || '',
    cc: headers.cc || '',
    subject: headers.subject || '（无主题）',
    date: headers.date || '',
    messageId: headers['message-id'] || '',
    text: truncated ? `${fullText.slice(0, MAX_BODY_CHARS)}\n…（正文共 ${fullText.length} 字，已截断）` : fullText,
    truncated,
    attachments
  }
}

/* ======================== 零依赖原生 TLS IMAP 客户端 ======================== */

function quoteImap(str) {
  return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

class SimpleImapClient {
  constructor(account, timeoutMs = DEFAULT_TIMEOUT_MS) {
    this.account = account
    this.timeoutMs = timeoutMs
    this.socket = null
    this.buffer = Buffer.alloc(0)
    this.tagSeq = 0
    this.waiter = null
  }

  async connect() {
    const { imapHost, imapPort = 993, imapSecure = true } = this.account
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`连接 IMAP 服务器超时（${imapHost}:${imapPort}）`)), this.timeoutMs)
      const onConnect = () => {
        clearTimeout(timer)
        resolve()
      }
      const onError = (err) => {
        clearTimeout(timer)
        reject(new Error(`无法连接 IMAP 服务器（${imapHost}:${imapPort}）：${err.message}`))
      }
      this.socket = imapSecure
        ? tls.connect({ host: imapHost, port: Number(imapPort), servername: imapHost, rejectUnauthorized: true }, onConnect)
        : net.connect({ host: imapHost, port: Number(imapPort) }, onConnect)
      this.socket.once('error', onError)
      this.socket.on('data', (chunk) => this._onData(chunk))
      this.socket.on('close', () => {
        if (this.waiter) {
          const w = this.waiter
          this.waiter = null
          w.reject(new Error('IMAP 连接已提前断开'))
        }
      })
    })
    // 等待服务器欢迎行 (* OK ...)
    await this._waitUntil((text) => /^\* (?:OK|PREAUTH)[^\r\n]*\r\n/i.test(text))
    this.buffer = Buffer.alloc(0)
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    if (this.waiter) {
      const text = this.buffer.toString('latin1')
      if (this.waiter.check(text)) {
        const w = this.waiter
        this.waiter = null
        clearTimeout(w.timer)
        w.resolve(this.buffer)
      }
    }
  }

  _waitUntil(checkFn) {
    const curText = this.buffer.toString('latin1')
    if (checkFn(curText)) return Promise.resolve(this.buffer)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new Error('IMAP 命令响应超时'))
      }, this.timeoutMs)
      this.waiter = { check: checkFn, resolve, reject, timer }
    })
  }

  async command(cmd) {
    const tag = `A${String(++this.tagSeq).padStart(4, '0')}`
    this.buffer = Buffer.alloc(0)
    const doneRe = new RegExp(`(?:^|\\r\\n)${tag} (OK|NO|BAD)([^\\r\\n]*)\\r\\n`, 'i')
    this.socket.write(`${tag} ${cmd}\r\n`)
    const rawBuf = await this._waitUntil((text) => doneRe.test(text))
    const rawLatin1 = rawBuf.toString('latin1')
    const m = doneRe.exec(rawLatin1)
    if (!m || m[1].toUpperCase() !== 'OK') {
      throw new Error(`IMAP 命令失败（${cmd.split(' ')[0]}）：${(m && m[2]) ? m[2].trim() : rawLatin1.slice(-200)}`)
    }
    return rawBuf
  }

  async login() {
    await this.command(`LOGIN ${quoteImap(this.account.email)} ${quoteImap(this.account.authCode)}`)
    // 网易 163/126/yeah 必须上报 IMAP ID 才允许 SELECT INBOX
    if (this.account.needImapId || /(?:163|126|yeah)\.(?:com|net)$/i.test(String(this.account.imapHost || ''))) {
      try {
        await this.command('ID ("name" "dsh-mail" "version" "1.0" "vendor" "dsh")')
      } catch { /* ignore if unsupported */ }
    }
  }

  async selectFolder(folder = 'INBOX') {
    const res = (await this.command(`EXAMINE ${quoteImap(folder)}`)).toString('latin1')
    const existsMatch = /\* (\d+) EXISTS/i.exec(res)
    return { totalInBox: existsMatch ? Number(existsMatch[1]) : 0 }
  }

  async selectFolderWritable(folder = 'INBOX') {
    const res = (await this.command(`SELECT ${quoteImap(folder)}`)).toString('latin1')
    const existsMatch = /\* (\d+) EXISTS/i.exec(res)
    return { totalInBox: existsMatch ? Number(existsMatch[1]) : 0 }
  }

  async searchUids(criteria = 'ALL') {
    const res = (await this.command(`UID SEARCH ${criteria}`)).toString('latin1')
    const uids = []
    for (const m of res.matchAll(/\* SEARCH([^\r\n]*)/gi)) {
      if (!m[1] || !m[1].trim()) continue
      for (const tok of m[1].trim().split(/\s+/)) {
        const n = Number(tok)
        if (Number.isFinite(n) && n > 0) uids.push(n)
      }
    }
    uids.sort((a, b) => a - b)
    return uids
  }

  async fetchLatestBySeq(totalInBox, count = 15) {
    const total = Number(totalInBox) || 0
    if (total <= 0) return []
    const start = Math.max(1, total - Math.max(1, Number(count) || 15) + 1)
    const rawBuf = await this.command(
      `FETCH ${start}:${total} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE)])`
    )
    return parseImapFetchBlocks(rawBuf)
  }

  async fetchHeaders(uids) {
    if (!uids.length) return []
    const seq = uids.join(',')
    const rawBuf = await this.command(
      `UID FETCH ${seq} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE)])`
    )
    return parseImapFetchBlocks(rawBuf)
  }

  async fetchFullMessage(uid, markRead = false) {
    const section = markRead ? 'BODY[]' : 'BODY.PEEK[]'
    const rawBuf = await this.command(`UID FETCH ${Number(uid)} (UID FLAGS ${section})`)
    const blocks = parseImapFetchBlocks(rawBuf)
    return blocks[0] || null
  }

  async close() {
    if (!this.socket) return
    try {
      await this.command('LOGOUT')
    } catch { /* ignore */ }
    try { this.socket.destroy() } catch { /* ignore */ }
    this.socket = null
  }
}

export function parseImapFetchBlocks(rawBuf) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf || ''), 'latin1')
  const latin1 = buf.toString('latin1')
  const blocks = []
  const startRe = /\* \d+ FETCH \(([^\r\n]*?)\{(\d+)\}\r\n/gi
  let m
  while ((m = startRe.exec(latin1)) !== null) {
    const meta = m[1]
    const litLen = Number(m[2])
    const bodyStart = m.index + m[0].length
    const bodyEnd = Math.min(buf.length, bodyStart + litLen)
    const literalBuf = buf.subarray(bodyStart, bodyEnd)
    const afterSnippet = latin1.slice(bodyEnd, Math.min(latin1.length, bodyEnd + 160))
    const combinedMeta = `${meta} ${afterSnippet.split(/\r\n/)[0] || ''}`
    const uidMatch = /\bUID (\d+)/i.exec(combinedMeta)
    const flagsMatch = /\bFLAGS \(([^)]*)\)/i.exec(combinedMeta)
    const dateMatch = /\bINTERNALDATE "([^"]+)"/i.exec(combinedMeta)
    const flags = flagsMatch ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : []
    blocks.push({
      uid: uidMatch ? Number(uidMatch[1]) : 0,
      flags,
      unread: !flags.some((f) => f.toLowerCase() === '\\seen'),
      internalDate: dateMatch ? dateMatch[1] : '',
      literalBuf,
      literalText: literalBuf.toString('latin1')
    })
    startRe.lastIndex = bodyEnd
  }
  return blocks
}

/* ======================== 零依赖原生 TLS SMTP 发信 ======================== */

function encodeHeaderUtf8(text) {
  const s = String(text || '').replace(/[\r\n]+/g, ' ').trim()
  if (/^[\x20-\x7E]*$/.test(s)) return s
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`
}

function parseAddressList(raw) {
  return String(raw || '')
    .split(/[;,，；\s]+/)
    .map((s) => s.trim().replace(/^<|>$/g, ''))
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
}

function buildRfc822Email({ fromEmail, fromName, toList, ccList, subject, body }) {
  const fromHeader = fromName
    ? `${encodeHeaderUtf8(fromName)} <${fromEmail}>`
    : `<${fromEmail}>`
  const b64Body = Buffer.from(String(body || ''), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
    .trimEnd()
  const lines = [
    `From: ${fromHeader}`,
    `To: ${toList.join(', ')}`,
    ...(ccList.length ? [`Cc: ${ccList.join(', ')}`] : []),
    `Subject: ${encodeHeaderUtf8(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <dsh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}@${fromEmail.split('@')[1] || 'dsh.local'}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Body
  ]
  // SMTP dot-stuffing
  return lines.join('\r\n').replace(/(^|\r\n)\./g, '$1..')
}

async function runSmtpSession(account, fn, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const { smtpHost, smtpPort = 465, smtpSecure = true, smtpStartTls = false } = account
  let socket = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`连接 SMTP 服务器超时（${smtpHost}:${smtpPort}）`)), timeoutMs)
    const onOk = () => { clearTimeout(timer); resolve(sock) }
    const onErr = (err) => { clearTimeout(timer); reject(new Error(`无法连接 SMTP 服务器（${smtpHost}:${smtpPort}）：${err.message}`)) }
    const sock = smtpSecure
      ? tls.connect({ host: smtpHost, port: Number(smtpPort), servername: smtpHost, rejectUnauthorized: true }, onOk)
      : net.connect({ host: smtpHost, port: Number(smtpPort) }, onOk)
    sock.once('error', onErr)
  })

  let buf = ''
  let waiter = null
  const attachListeners = (sock) => {
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      if (waiter) {
        const lines = buf.split(/\r\n/)
        for (const ln of lines) {
          if (/^\d{3} /.test(ln)) {
            const w = waiter
            waiter = null
            clearTimeout(w.timer)
            const out = buf
            buf = ''
            w.resolve({ code: Number(ln.slice(0, 3)), text: out })
            break
          }
        }
      }
    })
  }
  attachListeners(socket)

  const readReply = () => {
    const lines = buf.split(/\r\n/)
    for (const ln of lines) {
      if (/^\d{3} /.test(ln)) {
        const out = buf
        buf = ''
        return Promise.resolve({ code: Number(ln.slice(0, 3)), text: out })
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null
        reject(new Error('SMTP 响应超时'))
      }, timeoutMs)
      waiter = { resolve, reject, timer }
    })
  }

  const cmd = async (line, expectCodes = [250]) => {
    buf = ''
    socket.write(`${line}\r\n`)
    const rep = await readReply()
    if (!expectCodes.includes(rep.code)) {
      throw new Error(`SMTP ${line.split(' ')[0]} 失败（${rep.code}）：${rep.text.trim()}`)
    }
    return rep
  }

  try {
    const greet = await readReply()
    if (greet.code !== 220) throw new Error(`SMTP 欢迎异常（${greet.code}）：${greet.text.trim()}`)
    await cmd('EHLO dsh.local', [250])

    if (!smtpSecure && smtpStartTls) {
      await cmd('STARTTLS', [220])
      socket = await new Promise((resolve, reject) => {
        const upgraded = tls.connect({ socket, servername: smtpHost, rejectUnauthorized: true }, () => resolve(upgraded))
        upgraded.once('error', reject)
      })
      buf = ''
      attachListeners(socket)
      await cmd('EHLO dsh.local', [250])
    }

    await cmd('AUTH LOGIN', [334])
    await cmd(Buffer.from(account.email, 'utf8').toString('base64'), [334])
    await cmd(Buffer.from(account.authCode, 'utf8').toString('base64'), [235])

    return await fn({ cmd, readReply, socket })
  } finally {
    try { socket.write('QUIT\r\n') } catch { /* ignore */ }
    try { socket.destroy() } catch { /* ignore */ }
  }
}

export async function testMailConnection({ accountId = '', configFile = '', testImap = null, testSmtp = null } = {}) {
  const account = resolveMailAccount(accountId, configFile)
  if (!account) {
    return { ok: false, error: '尚未配置邮箱账号，请先在右键「邮箱设置」中添加邮箱与授权码。' }
  }
  const result = { ok: false, email: account.email, imapOk: false, smtpOk: false }
  try {
    if (typeof testImap === 'function') {
      Object.assign(result, await testImap(account))
    } else {
      const imap = new SimpleImapClient(account)
      try {
        await imap.connect()
        await imap.login()
        const box = await imap.selectFolder('INBOX')
        const unseen = await imap.searchUids('UNSEEN')
        result.imapOk = true
        result.totalInBox = box.totalInBox
        result.unreadTotal = unseen.length
      } finally {
        await imap.close()
      }
    }
  } catch (err) {
    result.imapError = String((err && err.message) || err)
  }

  try {
    if (typeof testSmtp === 'function') {
      Object.assign(result, await testSmtp(account))
    } else {
      await runSmtpSession(account, async () => {})
      result.smtpOk = true
    }
  } catch (err) {
    result.smtpError = String((err && err.message) || err)
  }

  result.ok = Boolean(result.imapOk && result.smtpOk)
  if (!result.ok) {
    result.error = [result.imapError ? `IMAP: ${result.imapError}` : '', result.smtpError ? `SMTP: ${result.smtpError}` : '']
      .filter(Boolean)
      .join('；')
  }
  return result
}

export async function executeSendEmail({
  to = '',
  cc = '',
  subject = '',
  body = '',
  account: accountSelector = '',
  configFile = '',
  smtpSend = null
} = {}) {
  const account = resolveMailAccount(accountSelector, configFile)
  if (!account) {
    return { ok: false, code: 'MAIL_NOT_CONFIGURED', error: '尚未配置邮箱账号，请先在右键「邮箱设置」中配置邮箱与授权码。' }
  }
  const toList = parseAddressList(to)
  const ccList = parseAddressList(cc)
  const cleanSubject = String(subject || '').replace(/[\r\n]+/g, ' ').trim()
  const cleanBody = String(body || '').trim()

  if (!toList.length) {
    return { ok: false, code: 'INVALID_TO', error: '请填写有效的收件人邮箱地址' }
  }
  if (!cleanSubject) {
    return { ok: false, code: 'INVALID_SUBJECT', error: '邮件主题不能为空' }
  }
  if (!cleanBody) {
    return { ok: false, code: 'INVALID_BODY', error: '邮件正文不能为空' }
  }

  const rawMime = buildRfc822Email({
    fromEmail: account.email,
    fromName: account.displayName || '',
    toList,
    ccList,
    subject: cleanSubject,
    body: cleanBody
  })

  try {
    if (typeof smtpSend === 'function') {
      await smtpSend({ account, toList, ccList, subject: cleanSubject, body: cleanBody, rawMime })
    } else {
      await runSmtpSession(account, async ({ cmd }) => {
        await cmd(`MAIL FROM:<${account.email}>`, [250])
        for (const addr of [...toList, ...ccList]) {
          await cmd(`RCPT TO:<${addr}>`, [250, 251])
        }
        await cmd('DATA', [354])
        await cmd(`${rawMime}\r\n.`, [250])
      })
    }
    return {
      ok: true,
      from: account.email,
      to: toList,
      cc: ccList,
      subject: cleanSubject
    }
  } catch (err) {
    return {
      ok: false,
      code: 'SMTP_SEND_FAILED',
      error: `邮件发送失败：${String((err && err.message) || err)}`
    }
  }
}

/* ======================== AI 娘 3 个只读邮箱工具 ======================== */

function formatHeaderItem(block) {
  const hdrs = parseRawHeaders(block.literalBuf || block.literalText)
  const dateStr = hdrs.date || block.internalDate || ''
  const ts = parseEmailTimestamp(hdrs.date, block.internalDate)
  return {
    uid: block.uid,
    unread: Boolean(block.unread),
    from: hdrs.from || '',
    to: hdrs.to || '',
    cc: hdrs.cc || '',
    subject: hdrs.subject || '（无主题）',
    date: dateStr,
    _ts: ts
  }
}

function stripTs(item) {
  const { _ts: _drop, ...rest } = item
  return rest
}

/**
 * 兼容 QQ 邮箱等「UID/序号与收信时间并非严格单调递增」的 IMAP 服务器：
 * 优先按 SINCE 30 天 -> 90 天 -> 365 天窗口捞出近期真实邮件 UID，再按真实时间戳降序排列。
 */
async function collectRecentUidsByDateWindow(imap, { onlyUnread = false, minNeeded = 20, maxFetch = 80 } = {}) {
  const windows = [30, 90, 365]
  let best = []
  for (const days of windows) {
    try {
      const criteria = `${onlyUnread ? 'UNSEEN ' : ''}SINCE ${formatImapSinceDate(days)}`
      const uids = await imap.searchUids(criteria)
      if (uids.length > best.length) best = uids
      if (best.length >= minNeeded) break
    } catch { /* fallback below */ }
  }
  if (best.length) return best.slice(-maxFetch)
  const fallback = await imap.searchUids(onlyUnread ? 'UNSEEN' : 'ALL')
  return fallback.slice(-maxFetch)
}

export function buildJarvisMailTools({ configFile = '', imapFactory = null } = {}) {
  const makeImap = (account) => (typeof imapFactory === 'function' ? imapFactory(account) : new SimpleImapClient(account))

  const listTool = {
    name: 'mail_list',
    description:
      '查看用户邮箱收件箱中的近期邮件或未读邮件列表（只读，不改变未读状态）。支持 QQ / 163 / Gmail / Outlook / 企业邮箱。用户问「有什么新邮件」「未读邮件有哪些」「查下邮箱」时调用。',
    parameters: {
      type: 'object',
      properties: {
        onlyUnread: { type: 'boolean', description: '是否仅列出未读邮件，默认 false' },
        limit: { type: 'integer', description: '返回条数上限，默认 15，最大 30' },
        folder: { type: 'string', description: '邮箱文件夹名，默认 INBOX' },
        account: { type: 'string', description: '可选：多邮箱时指定邮箱地址或备注名，留空用默认邮箱' }
      }
    },
    async execute(args) {
      const account = resolveMailAccount(args?.account, configFile)
      if (!account) {
        return {
          ok: false,
          configured: false,
          error: '尚未配置邮箱账号。请提示用户右键点击 AI 娘打开「邮箱设置」，填入邮箱地址与授权码保存即可使用。'
        }
      }
      const limit = Math.max(1, Math.min(30, Number(args?.limit) || 15))
      const folder = String(args?.folder || 'INBOX').trim() || 'INBOX'
      const onlyUnread = Boolean(args?.onlyUnread)
      const imap = makeImap(account)
      try {
        await imap.connect()
        await imap.login()
        const { totalInBox } = await imap.selectFolder(folder)
        const unseenUids = await imap.searchUids('UNSEEN')
        const targetUids = await collectRecentUidsByDateWindow(imap, {
          onlyUnread,
          minNeeded: limit,
          maxFetch: Math.max(limit * 2, 40)
        })
        const blocks = targetUids.length ? await imap.fetchHeaders(targetUids) : []
        const messages = blocks
          .map(formatHeaderItem)
          .sort((a, b) => (b._ts - a._ts) || (b.uid - a.uid))
          .slice(0, limit)
          .map(stripTs)
        return {
          ok: true,
          account: account.email,
          folder,
          totalInBox,
          unreadTotal: unseenUids.length,
          count: messages.length,
          messages
        }
      } catch (err) {
        return { ok: false, isError: true, error: `读取邮件列表失败：${String((err && err.message) || err)}` }
      } finally {
        await imap.close()
      }
    }
  }

  const searchTool = {
    name: 'mail_search',
    description:
      '按关键词（主题、发件人或邮箱）搜索用户邮箱中的邮件（支持中文关键词，扫描最近 80 封邮件头）。用户问「找一下某某发的邮件」「搜一下关于发票/审稿/会议的邮件」时调用。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（发件人、主题或邮箱地址片段）' },
        folder: { type: 'string', description: '邮箱文件夹名，默认 INBOX' },
        limit: { type: 'integer', description: '最多返回条数，默认 12，最大 25' },
        account: { type: 'string', description: '可选：指定邮箱账号' }
      },
      required: ['query']
    },
    async execute(args) {
      const account = resolveMailAccount(args?.account, configFile)
      if (!account) {
        return {
          ok: false,
          configured: false,
          error: '尚未配置邮箱账号。请提示用户右键点击 AI 娘打开「邮箱设置」添加邮箱与授权码。'
        }
      }
      const query = String(args?.query || '').trim()
      if (!query) return { ok: false, error: '请提供搜索关键词 query' }
      const limit = Math.max(1, Math.min(25, Number(args?.limit) || 12))
      const folder = String(args?.folder || 'INBOX').trim() || 'INBOX'
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
      const imap = makeImap(account)
      try {
        await imap.connect()
        await imap.login()
        await imap.selectFolder(folder)
        const recentUids = await collectRecentUidsByDateWindow(imap, {
          onlyUnread: false,
          minNeeded: 60,
          maxFetch: 120
        })
        const blocks = recentUids.length ? await imap.fetchHeaders(recentUids) : []
        const hits = blocks
          .map(formatHeaderItem)
          .filter((m) => {
            const hay = `${m.from} ${m.to} ${m.subject} ${m.date}`.toLowerCase()
            return tokens.every((tok) => hay.includes(tok))
          })
          .sort((a, b) => (b._ts - a._ts) || (b.uid - a.uid))
          .slice(0, limit)
          .map(stripTs)
        return {
          ok: true,
          account: account.email,
          query,
          scanned: blocks.length,
          count: hits.length,
          messages: hits
        }
      } catch (err) {
        return { ok: false, isError: true, error: `搜索邮件失败：${String((err && err.message) || err)}` }
      } finally {
        await imap.close()
      }
    }
  }

  const readTool = {
    name: 'mail_read',
    description:
      '按邮件 uid 读取指定邮件的完整正文、发件人、收件人、主题与附件列表（默认只读不标已读）。先通过 mail_list 或 mail_search 获取 uid 再调用。',
    parameters: {
      type: 'object',
      properties: {
        uid: { type: 'integer', description: '邮件 UID（由 mail_list 或 mail_search 返回）' },
        folder: { type: 'string', description: '邮箱文件夹名，默认 INBOX' },
        markRead: { type: 'boolean', description: '是否同时将该邮件标为已读，默认 false' },
        account: { type: 'string', description: '可选：指定邮箱账号' }
      },
      required: ['uid']
    },
    async execute(args) {
      const account = resolveMailAccount(args?.account, configFile)
      if (!account) {
        return {
          ok: false,
          configured: false,
          error: '尚未配置邮箱账号。请提示用户右键点击 AI 娘打开「邮箱设置」添加邮箱与授权码。'
        }
      }
      const uid = Number(args?.uid)
      if (!Number.isFinite(uid) || uid <= 0) return { ok: false, error: '请提供有效的邮件 uid' }
      const folder = String(args?.folder || 'INBOX').trim() || 'INBOX'
      const markRead = Boolean(args?.markRead)
      const imap = makeImap(account)
      try {
        await imap.connect()
        await imap.login()
        if (markRead) await imap.selectFolderWritable(folder)
        else await imap.selectFolder(folder)
        const block = await imap.fetchFullMessage(uid, markRead)
        if (!block) return { ok: false, error: `未找到 UID=${uid} 的邮件` }
        const parsed = parseMimeMessage(block.literalText)
        return {
          ok: true,
          account: account.email,
          uid: block.uid || uid,
          unread: markRead ? false : Boolean(block.unread),
          ...parsed
        }
      } catch (err) {
        return { ok: false, isError: true, error: `读取邮件正文失败：${String((err && err.message) || err)}` }
      } finally {
        await imap.close()
      }
    }
  }

  return [listTool, searchTool, readTool]
}
