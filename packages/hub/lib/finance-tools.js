import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'

import { resolveObsidianVaultPath } from './obsidian-tools.js'
import { discoverAdbMdnsEndpoints, isTcpEndpointReachable, readPhoneConfig, resolveAdbBinary, savePhoneConfig } from './phone-tools.js'

const execFileAsync = promisify(execFile)

const WECHAT_READER_BRIDGE_KEY = Symbol.for('dsh.wechatReader')
const ALIPAY_BILLS_URI = 'alipays://platformapi/startapp?appId=20000003'
const ALIPAY_UI_REMOTE = '/sdcard/dsh_alipay_bills.xml'

const DEFAULT_ACCOUNTS = [
  { id: 'wechat', name: '微信', type: 'ewallet' },
  { id: 'alipay', name: '支付宝', type: 'ewallet' },
  { id: 'bank', name: '银行卡', type: 'bank' },
  { id: 'cash', name: '现金', type: 'cash' }
]

const SKIP_BILL_STATUS_RE = /(交易关闭|已全额退款|全额退款|已关闭|退款成功|对方已退还)/

const CATEGORY_RULES = [
  { cat: '餐饮美食', re: /(外卖|美团|饿了么|闪购|瑞幸|星巴克|霸王茶姬|蜜雪|奶茶|咖啡|火锅|面|饭|炸鸡|烧烤|食堂|餐厅|小吃|肯德基|麦当劳|鱼你在一起|早餐|午饭|晚饭|夜宵|餐饮|美食)/i },
  { cat: '交通出行', re: /(地铁|公交|滴滴|高德|打车|曹操|出租车|高铁|12306|机票|航空|加油|停车|充电桩|高速|通行费|单车|出行|交通)/i },
  { cat: '日用百货', re: /(超市|便利店|盒马|山姆|沃尔玛|卷纸|纸巾|洗发|日用|百货|拼多多|淘宝|天猫|京东|快递|菜鸟|顺丰)/i },
  { cat: '数码软件', re: /(Apple|iCloud|App Store|OpenAI|Claude|DeepSeek|Cursor|火山引擎|阿里云|腾讯云|服务器|域名|云|会员|VIP|话费|流量|宽带|联通|移动|电信|电费|水费|燃气|数码)/i },
  { cat: '医疗健康', re: /(医院|药房|买药|体检|挂号|诊所|牙科|健身|运动|医疗|健康)/i },
  { cat: '居住缴费', re: /(房租|物业|水电|燃气|供暖|宽带|房贷|公寓)/i },
  { cat: '娱乐休闲', re: /(电影|猫眼|演出|KTV|游戏|Steam|B站|bilibili|网易云|QQ音乐|旅游|酒店|景点|休闲)/i },
  { cat: '投资理财', re: /(余额宝|零钱通|基金|股票|理财|收益发放|利息|定期)/i },
  { cat: '工资收入', re: /(工资|薪资|奖金|兼职|报销|劳务|稿费|退款|收款|转入)/i }
]

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function getFinanceDbPath(customPath = '') {
  if (customPath) return customPath
  return path.join(getDshHome(), 'agent-cockpit', 'finance.sqlite')
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

function formatDateYmd(ms) {
  const d = new Date(Number(ms) || Date.now())
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function formatMonthYm(ms) {
  const d = new Date(Number(ms) || Date.now())
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`
}

function roundMoney(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.round(n * 100) / 100
}

export function guessCategory(title = '', rawCategory = '', direction = 'expense') {
  const cleanRaw = String(rawCategory || '').trim()
  if (cleanRaw && !/^(其他|未分类|商户消费|扫二维码付款|转账|红包|\/|-)$/i.test(cleanRaw)) {
    return cleanRaw.slice(0, 24)
  }
  const hay = `${title || ''} ${cleanRaw}`.trim()
  for (const r of CATEGORY_RULES) {
    if (r.re.test(hay)) return r.cat
  }
  return direction === 'income' ? '其他收入' : '其他支出'
}

function resolveAccountIdByName(db, rawName, fallbackId = 'wechat') {
  const q = String(rawName || '').trim()
  const rows = db.prepare('SELECT id, name, type FROM accounts').all()
  if (!q) return rows.some((r) => r.id === fallbackId) ? fallbackId : (rows[0]?.id || 'wechat')
  const low = q.toLowerCase()
  const exact = rows.find((r) => r.id.toLowerCase() === low || r.name.toLowerCase() === low)
  if (exact) return exact.id
  if (/微信|零钱|wx|wechat/i.test(q)) return 'wechat'
  if (/支付宝|花呗|余额宝|alipay/i.test(q)) return 'alipay'
  if (/银行|招行|工行|建行|农行|中行|储蓄|信用|卡|bank/i.test(q)) {
    const partial = rows.find((r) => r.name.toLowerCase().includes(low) || low.includes(r.name.toLowerCase()))
    return partial ? partial.id : 'bank'
  }
  if (/现金|cash/i.test(q)) return 'cash'
  const partial = rows.find((r) => r.name.toLowerCase().includes(low) || low.includes(r.name.toLowerCase()))
  return partial ? partial.id : fallbackId
}

export function openFinanceDb(customDbPath = '') {
  const dbFile = customDbPath === ':memory:' ? ':memory:' : getFinanceDbPath(customDbPath)
  if (dbFile !== ':memory:') {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  }
  const db = new DatabaseSync(dbFile)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'ewallet',
      balance REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK(direction IN ('expense','income','transfer')),
      amount REAL NOT NULL,
      category TEXT NOT NULL DEFAULT '其他支出',
      title TEXT NOT NULL,
      account_id TEXT NOT NULL,
      target_account_id TEXT DEFAULT '',
      occurred_at INTEGER NOT NULL,
      occurred_date TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual',
      source_ref TEXT UNIQUE,
      note TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      deleted_at INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(occurred_date DESC, occurred_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tx_acc ON transactions(account_id);
    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  const now = Date.now()
  const insAcc = db.prepare('INSERT OR IGNORE INTO accounts(id, name, type, balance, updated_at) VALUES(?, ?, ?, 0, ?)')
  for (const a of DEFAULT_ACCOUNTS) {
    insAcc.run(a.id, a.name, a.type, now)
  }
  return db
}

function getOrCreateWebhookToken(db) {
  const row = db.prepare("SELECT value FROM sync_meta WHERE key = 'webhook_token'").get()
  if (row && row.value) return String(row.value)
  const tok = `dshfin_${randomBytes(12).toString('hex')}`
  db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)').run('webhook_token', tok, Date.now())
  return tok
}

function adjustAccountBalance(db, accountId, delta, now = Date.now()) {
  if (!accountId || !Number.isFinite(delta) || delta === 0) return
  db.prepare('UPDATE accounts SET balance = ROUND(balance + ?, 2), updated_at = ? WHERE id = ?').run(delta, now, accountId)
}

export function insertTransaction(db, {
  direction = 'expense',
  amount,
  category = '',
  title = '',
  account = '',
  targetAccount = '',
  occurredAt = Date.now(),
  source = 'manual',
  sourceRef = null,
  note = '',
  updateBalance = true
}) {
  const dir = ['expense', 'income', 'transfer'].includes(String(direction).toLowerCase())
    ? String(direction).toLowerCase()
    : 'expense'
  const amt = roundMoney(Math.abs(Number(amount)))
  if (!Number.isFinite(amt) || amt <= 0) {
    return { ok: false, error: '金额必须大于 0' }
  }
  const cleanTitle = String(title || '').trim().slice(0, 120) || (dir === 'income' ? '收入' : dir === 'transfer' ? '账户转账' : '消费')
  const occMs = Number.isFinite(Number(occurredAt)) && Number(occurredAt) > 0 ? Math.round(Number(occurredAt)) : Date.now()
  const occDate = formatDateYmd(occMs)
  const defaultAcc = source.startsWith('alipay') ? 'alipay' : source.startsWith('wechat') ? 'wechat' : 'wechat'
  const accountId = resolveAccountIdByName(db, account, defaultAcc)
  const targetAccId = dir === 'transfer' ? resolveAccountIdByName(db, targetAccount, accountId === 'wechat' ? 'bank' : 'wechat') : ''
  const cat = dir === 'transfer' ? '账户转账' : guessCategory(cleanTitle, category, dir)
  const ref = sourceRef ? String(sourceRef).trim().slice(0, 180) : null

  if (ref) {
    const dup = db.prepare('SELECT id FROM transactions WHERE source_ref = ?').get(ref)
    if (dup) return { ok: true, duplicate: true, id: dup.id }
  }

  const id = `tx_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`
  const now = Date.now()
  db.prepare(`
    INSERT INTO transactions(id, direction, amount, category, title, account_id, target_account_id, occurred_at, occurred_date, source, source_ref, note, created_at, deleted_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(id, dir, amt, cat, cleanTitle, accountId, targetAccId, occMs, occDate, source, ref, String(note || '').slice(0, 300), now)

  if (updateBalance) {
    if (dir === 'expense') adjustAccountBalance(db, accountId, -amt, now)
    else if (dir === 'income') adjustAccountBalance(db, accountId, amt, now)
    else if (dir === 'transfer') {
      adjustAccountBalance(db, accountId, -amt, now)
      if (targetAccId && targetAccId !== accountId) adjustAccountBalance(db, targetAccId, amt, now)
    }
  }

  return {
    ok: true,
    duplicate: false,
    transaction: {
      id,
      direction: dir,
      amount: amt,
      category: cat,
      title: cleanTitle,
      accountId,
      targetAccountId: targetAccId,
      occurredAt: occMs,
      occurredDate: occDate,
      source
    }
  }
}

export function deleteTransaction(db, txId) {
  const row = db.prepare('SELECT * FROM transactions WHERE id = ? AND deleted_at = 0').get(String(txId || '').trim())
  if (!row) return { ok: false, error: `未找到记录：${txId}` }
  const now = Date.now()
  db.prepare('UPDATE transactions SET deleted_at = ? WHERE id = ?').run(now, row.id)
  if (row.direction === 'expense') adjustAccountBalance(db, row.account_id, row.amount, now)
  else if (row.direction === 'income') adjustAccountBalance(db, row.account_id, -row.amount, now)
  else if (row.direction === 'transfer') {
    adjustAccountBalance(db, row.account_id, row.amount, now)
    if (row.target_account_id) adjustAccountBalance(db, row.target_account_id, -row.amount, now)
  }
  return { ok: true, deletedId: row.id, title: row.title, amount: row.amount }
}

/* ======================== 1. 支付宝账单 XML 解析与无线 ADB 直读 ======================== */

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function parseAlipayRelativeTime(datePart, timePart, nowMs = Date.now()) {
  const now = new Date(nowMs)
  const dStr = String(datePart || '').trim()
  const tStr = String(timePart || '').trim()
  let year = now.getFullYear()
  let month = now.getMonth() + 1
  let day = now.getDate()

  if (dStr === '今天' || !dStr) {
    // keep today
  } else if (dStr === '昨天') {
    const yest = new Date(nowMs - 86400_000)
    year = yest.getFullYear()
    month = yest.getMonth() + 1
    day = yest.getDate()
  } else if (dStr === '前天') {
    const d2 = new Date(nowMs - 2 * 86400_000)
    year = d2.getFullYear()
    month = d2.getMonth() + 1
    day = d2.getDate()
  } else if (/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.test(dStr)) {
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(dStr)
    year = Number(m[1]); month = Number(m[2]); day = Number(m[3])
  } else if (/^(\d{1,2})[-/](\d{1,2})$/.test(dStr)) {
    const m = /^(\d{1,2})[-/](\d{1,2})$/.exec(dStr)
    month = Number(m[1]); day = Number(m[2])
    // 跨年保护：若解析出的月份大于当前月份 + 1，则视为去年
    if (month > now.getMonth() + 2) year -= 1
  }

  let hour = 12
  let minute = 0
  const tm = /^(\d{1,2}):(\d{2})$/.exec(tStr)
  if (tm) {
    hour = Number(tm[1])
    minute = Number(tm[2])
  }
  const parsed = new Date(year, month - 1, day, hour, minute, 0, 0)
  return Number.isNaN(parsed.getTime()) ? nowMs : parsed.getTime()
}

/**
 * 解析支付宝「账单列表页」（alipays://platformapi/startapp?appId=20000003）的结构化 XML：
 * 精确读取 com.alipay.mobile.bill.list:id/billName、billAmount、categoryTextView、timeInfo1/2、billStatus 与月度统计行。
 */
export function parseAlipayBillsXml(xmlText, nowMs = Date.now()) {
  const src = String(xmlText || '')
  const nodeRe = /<node\s+([^>]+?)\/?>/g
  const rows = []
  let monthLabel = ''
  let monthStats = ''
  let current = null

  const flushCurrent = () => {
    if (!current || !current.title || current.amount === null) return
    const status = String(current.status || '').trim()
    if (status && SKIP_BILL_STATUS_RE.test(status)) return
    const occurredAt = parseAlipayRelativeTime(current.timeInfo1, current.timeInfo2, nowMs)
    const occurredDate = formatDateYmd(occurredAt)
    rows.push({
      title: current.title,
      amount: roundMoney(Math.abs(current.amount)),
      direction: current.direction,
      category: guessCategory(current.title, current.category, current.direction),
      status,
      occurredAt,
      occurredDate,
      timeLabel: `${current.timeInfo1 || ''} ${current.timeInfo2 || ''}`.trim()
    })
  }

  let match
  while ((match = nodeRe.exec(src)) !== null) {
    const attrsStr = match[1]
    const ridM = /resource-id="([^"]*)"/.exec(attrsStr)
    if (!ridM) continue
    const rid = ridM[1]
    if (!rid.includes('bill.list:id/')) continue
    const txtM = /text="([^"]*)"/.exec(attrsStr)
    const descM = /content-desc="([^"]*)"/.exec(attrsStr)
    const text = decodeXmlEntities(txtM ? txtM[1] : '').trim()
    const desc = decodeXmlEntities(descM ? descM[1] : '').trim()

    if (rid.endsWith(':id/month_num') && text) {
      monthLabel = text
    } else if (rid.endsWith(':id/bill_list_statistics') && text) {
      monthStats = text
    } else if (rid.endsWith(':id/billName') && text) {
      flushCurrent()
      current = { title: text, amount: null, direction: 'expense', category: '', status: '', timeInfo1: '', timeInfo2: '' }
    } else if (current && rid.endsWith(':id/billAmount')) {
      const cleaned = text.replace(/[,￥¥\s]/g, '')
      const num = Number(cleaned)
      if (Number.isFinite(num) && num !== 0) {
        current.amount = Math.abs(num)
        current.direction = (cleaned.startsWith('-') || desc.startsWith('支出')) ? 'expense' : 'income'
      }
    } else if (current && rid.endsWith(':id/categoryTextView') && text) {
      current.category = text
    } else if (current && rid.endsWith(':id/billStatus') && text) {
      current.status = text
    } else if (current && rid.endsWith(':id/timeInfo1') && text) {
      current.timeInfo1 = text
    } else if (current && rid.endsWith(':id/timeInfo2') && text) {
      current.timeInfo2 = text
    }
  }
  flushCurrent()

  // 为每条记录生成稳定去重指纹（同一分钟同商户同金额多次下单通过同页序号区分，不互相覆盖）
  const seenKeyCount = new Map()
  const items = rows.map((r) => {
    const baseKey = `${r.occurredDate}_${r.occurredAt}_${r.direction}_${r.amount.toFixed(2)}_${r.title}`
    const seq = (seenKeyCount.get(baseKey) || 0) + 1
    seenKeyCount.set(baseKey, seq)
    const hash = createHash('sha1').update(`${baseKey}#${seq}`).digest('hex').slice(0, 16)
    return { ...r, sourceRef: `alipay_adb:${hash}` }
  })

  return { monthLabel, monthStats, items }
}

export async function checkPhoneReadyForFinance({
  adbPath = '',
  phoneConfigFile = '',
  runAdb: customRunAdb = null,
  wakeIfAsleep = true
} = {}) {
  const adbBin = customRunAdb ? (adbPath || 'adb') : resolveAdbBinary(adbPath, phoneConfigFile)
  if (!adbBin) {
    return { ok: true, connected: false, locked: false, serial: '', message: '未检测到本地 ADB，请先配置无线调试' }
  }

  const runAdb = customRunAdb || (async (args, timeoutMs = 8000) => {
    const { stdout, stderr } = await execFileAsync(adbBin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    return { stdout: String(stdout || ''), stderr: String(stderr || '') }
  })

  const findOnlineSerial = async () => {
    const r = await runAdb(['devices', '-l'], 5000)
    const lines = String(r.stdout || '').split(/\r?\n/).filter((l) => /\bdevice\b/.test(l) && !l.startsWith('List'))
    return lines.length ? lines[0].trim().split(/\s+/)[0] : ''
  }

  const cfg = readPhoneConfig(phoneConfigFile)
  let serial = ''
  try {
    serial = await findOnlineSerial()
    // 1) 上次端口若 TCP 仍可达，优先毫秒级直连（即使手机已息屏也能唤醒连接）
    if (!serial && cfg.lastEndpoint && (customRunAdb || await isTcpEndpointReachable(cfg.lastEndpoint, 450))) {
      await runAdb(['connect', cfg.lastEndpoint], 4500).catch(() => {})
      serial = await findOnlineSerial()
    }
    // 2) 无线调试端口变动时，优先使用纯 Node.js 多网卡 mDNS 自动发现（绕过 Windows Hyper-V/Tailscale 虚拟网卡导致 adb mdns 失效的问题）
    if (!serial && !customRunAdb) {
      const hintIp = String(cfg.lastEndpoint || '').split(':')[0] || ''
      const discovered = await discoverAdbMdnsEndpoints({ timeoutMs: 1500, hintIp }).catch(() => [])
      for (const item of discovered) {
        if (!item || !item.endpoint) continue
        await runAdb(['connect', item.endpoint], 4500).catch(() => {})
        serial = await findOnlineSerial()
        if (serial) break
      }
    }
    if (!serial && !customRunAdb) {
      const mdns = await runAdb(['mdns', 'services'], 4000).catch(() => ({ stdout: '' }))
      const m = /_adb-tls-connect\._tcp\.?\s+(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})/.exec(String(mdns.stdout || ''))
      if (m && m[1]) {
        await runAdb(['connect', m[1]], 4500).catch(() => {})
        serial = await findOnlineSerial()
      }
    }
    if (serial && !customRunAdb && /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial) && cfg.lastEndpoint !== serial) {
      try { savePhoneConfig({ adbPath: adbBin, lastEndpoint: serial }, phoneConfigFile) } catch { /* ignore */ }
    }
  } catch { /* handled below */ }

  if (!serial) {
    return {
      ok: true,
      connected: false,
      locked: false,
      serial: '',
      message: '小米手机未连上无线调试（若手机刚息屏或换过端口，请先点亮手机屏幕并确认「无线调试」开关已打开后再点重试）'
    }
  }

  const checkLocked = async () => {
    let locked = false
    let asleep = false
    try {
      const pol = String((await runAdb(['-s', serial, 'shell', 'dumpsys', 'window', 'policy'], 5000)).stdout || '')
      if (/screenState=SCREEN_STATE_(?:OFF|DOZE)/i.test(pol)) asleep = true
      if (/\bshowing=true\b/i.test(pol)) locked = true
    } catch { /* ignore */ }
    if (!locked) {
      try {
        const win = String((await runAdb(['-s', serial, 'shell', 'dumpsys', 'window'], 5000)).stdout || '')
        if (/mDreamingLockscreen=true|isStatusBarKeyguard=true|mShowingLockscreen=true/i.test(win)) {
          locked = true
        }
      } catch { /* ignore */ }
    }
    return { locked, asleep }
  }

  let st = await checkLocked()
  if ((st.asleep || st.locked) && wakeIfAsleep) {
    await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '224'], 4000).catch(() => {})
    if (!customRunAdb) await new Promise((r) => setTimeout(r, 450))
    await runAdb(['-s', serial, 'shell', 'wm', 'dismiss-keyguard'], 4000).catch(() => {})
    if (!customRunAdb) await new Promise((r) => setTimeout(r, 450))
    st = await checkLocked()
  }

  if (st.locked) {
    return {
      ok: true,
      connected: true,
      locked: true,
      serial,
      message: '小米手机当前处于锁屏状态（已自动亮屏），请先解锁手机后再继续同步支付宝账单与实时余额'
    }
  }

  return { ok: true, connected: true, locked: false, serial, message: '手机已连接且已解锁' }
}

export async function syncAlipayViaAdb(db, { pages = 3, adbPath = '', phoneConfigFile = '', runAdb: customRunAdb = null, nowMs = Date.now() } = {}) {
  const adbBin = customRunAdb ? (adbPath || 'adb') : resolveAdbBinary(adbPath, phoneConfigFile)
  if (!adbBin) return { ok: false, skipped: true, reason: '未检测到本地 ADB' }

  const runAdb = customRunAdb || (async (args, timeoutMs = 12_000) => {
    const { stdout, stderr } = await execFileAsync(adbBin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    return { stdout: String(stdout || ''), stderr: String(stderr || '') }
  })

  const phoneState = await checkPhoneReadyForFinance({ adbPath, phoneConfigFile, runAdb, wakeIfAsleep: true })
  if (!phoneState.connected) {
    return { ok: false, skipped: true, phoneOffline: true, reason: phoneState.message }
  }
  if (phoneState.locked) {
    return { ok: false, skipped: true, screenLocked: true, reason: phoneState.message }
  }
  const serial = phoneState.serial

  try {
    await runAdb(['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', ALIPAY_BILLS_URI], 10_000)
    await new Promise((r) => setTimeout(r, 2400))

    let added = 0
    let skippedDup = 0
    let monthStats = ''
    const totalPages = Math.max(1, Math.min(5, Number(pages) || 3))
    const seenRefs = new Set()

    for (let p = 0; p < totalPages; p++) {
      await runAdb(['-s', serial, 'shell', 'uiautomator', 'dump', ALIPAY_UI_REMOTE], 12_000)
      const xml = (await runAdb(['-s', serial, 'shell', 'cat', ALIPAY_UI_REMOTE], 8000)).stdout
      const parsed = parseAlipayBillsXml(xml, nowMs)
      if (parsed.monthStats && !monthStats) monthStats = parsed.monthStats
      let newOnThisPage = 0
      for (const item of parsed.items) {
        if (seenRefs.has(item.sourceRef)) continue
        seenRefs.add(item.sourceRef)
        const ins = insertTransaction(db, {
          direction: item.direction,
          amount: item.amount,
          category: item.category,
          title: item.title,
          account: 'alipay',
          occurredAt: item.occurredAt,
          source: 'alipay_adb',
          sourceRef: item.sourceRef,
          note: item.status || '',
          updateBalance: false
        })
        if (ins.ok && !ins.duplicate) {
          added += 1
          newOnThisPage += 1
        } else if (ins.duplicate) {
          skippedDup += 1
        }
      }
      if (p < totalPages - 1) {
        await runAdb(['-s', serial, 'shell', 'input', 'swipe', '600', '2150', '600', '850', '350'], 5000)
        await new Promise((r) => setTimeout(r, 1200))
      }
      if (p > 0 && newOnThisPage === 0 && parsed.items.length === 0) break
    }

    if (monthStats) {
      db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)').run('alipay_month_stats', monthStats, Date.now())
    }
    return { ok: true, added, skippedDup, scanned: seenRefs.size, monthStats }
  } catch (err) {
    return { ok: false, skipped: false, error: `支付宝账单读取失败：${String((err && err.message) || err)}` }
  }
}

/* ======================== 2. PC 微信「微信支付」本地库解析 ======================== */

export function parseWechatPayMessage(msg) {
  if (!msg || typeof msg !== 'object') return null
  const text = String(msg.content || msg.text || '').trim()
  if (!text) return null
  if (/(登录通知|安全提醒|账户变动提醒设置|积分|立减金到期|信用分|自动扣费服务开通|成功添加银行卡|可使用还款服务|转入零钱通，假期享收益|假期收益不间断|查看零钱通)/.test(text)) {
    return null
  }

  const amtMatch = /(?:已支付|已扣费|已续费|已收款|付款金额|支付金额|收款金额|金额|退款金额|入账金额|实付|使用[^\n¥￥]{1,20}支付|通过[^\n¥￥]{1,20}(?:扣款|自动续费))[^\d¥￥]{0,6}[¥￥]?\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text)
    || /[¥￥]\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text)
  if (!amtMatch) return null
  const amount = roundMoney(Number(amtMatch[1].replace(/,/g, '')))
  if (!Number.isFinite(amount) || amount <= 0) return null

  const isIncome = /(已收款|收款到账|收款通知|退款到账|已退款|零钱入账|转入零钱|收到转账|红包入账|收益发放)/.test(text)
  const isExpense = /(已支付|已扣费|已续费|微信支付凭证|付款金额|支付成功|扣费凭证|已付款|转账支出|消费|使用[^\n]{1,24}支付|通过[^\n]{1,24}(?:扣款|自动续费))/.test(text)
  if (!isIncome && !isExpense) return null
  const direction = isIncome && !/(已支付|已扣费|已续费|使用[^\n]{1,24}支付|通过[^\n]{1,24}(?:扣款|自动续费))/.test(text)
    ? 'income'
    : 'expense'

  const merchantMatch = /(?:收款方|商户名称|商家|扣费项目|续费项目|开通项目|商品|对方|付款方)[\s:：]*([^\n\r|；;，,]{1,48})/.exec(text)
  let rawTitle = merchantMatch ? merchantMatch[1].trim() : ''
  rawTitle = rawTitle.replace(/^[：:\s]+/, '').trim()
  if (/^(微信支付|对方已收款|支付成功)$/.test(rawTitle)) rawTitle = ''
  const title = rawTitle || (direction === 'income' ? '微信收款/退款' : '微信支付消费')

  const payMethodMatch = /(?:支付方式|扣款方式)[\s:：]+([^\n\r|；;]{1,28})/.exec(text)
    || /使用([^\n\r¥￥]{1,26}?)支付/.exec(text)
    || /通过([^\n\r¥￥]{1,26}?)(?:扣款|自动续费)/.exec(text)
  const payMethod = payMethodMatch ? payMethodMatch[1].trim() : ''
  // 微信支付渠道（零钱 / 零钱通 / 微信绑卡代扣）默认归入微信账户，支付方式保留在备注中便于核对
  const account = 'wechat'
  const occurredAt = Number(msg.time) > 1e12
    ? Number(msg.time)
    : (Number(msg.time) > 1e9 ? Number(msg.time) * 1000 : Date.now())
  const transIdMatch = /交易单号[\s:：]+([0-9A-Za-z_-]{8,48})/.exec(text)
  const refKey = transIdMatch
    ? `tx_${transIdMatch[1]}`
    : (msg.localId || msg.id || createHash('sha1').update(`${occurredAt}_${amount}_${title}`).digest('hex').slice(0, 14))

  return {
    direction,
    amount,
    title,
    category: guessCategory(title, '', direction),
    account,
    occurredAt,
    sourceRef: `wechat_db:${refKey}`,
    note: payMethod ? `支付方式：${payMethod}` : ''
  }
}

export async function syncWechatPayViaBridge(db, { limit = 100, wechatReader = null } = {}) {
  const reader = wechatReader || globalThis[WECHAT_READER_BRIDGE_KEY]
  if (!reader || typeof reader.getPayMessages !== 'function') {
    return { ok: false, skipped: true, reason: 'dsh-wechat 服务未就绪，已跳过微信支付本地同步' }
  }
  try {
    const res = await reader.getPayMessages(limit)
    if (!res || !res.ok) {
      return { ok: false, skipped: true, reason: (res && res.error) || '读取微信支付消息失败' }
    }
    let added = 0
    let skippedDup = 0
    let parsedCount = 0
    for (const msg of (res.messages || [])) {
      const parsed = parseWechatPayMessage(msg)
      if (!parsed) continue
      parsedCount += 1
      const ins = insertTransaction(db, {
        ...parsed,
        source: 'wechat_db',
        updateBalance: false
      })
      if (ins.ok && !ins.duplicate) added += 1
      else if (ins.duplicate) skippedDup += 1
    }
    return { ok: true, added, skippedDup, parsedCount }
  } catch (err) {
    return { ok: false, error: `微信支付同步异常：${String((err && err.message) || err)}` }
  }
}

/* ======================== 3. 微信 / 支付宝官方 CSV 账单解析 ======================== */

function decodeCsvSmart(buf) {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf)
  if (/(交易时间|交易单号|交易订单号|收\/支)/.test(utf8)) {
    return utf8.charCodeAt(0) === 0xfeff ? utf8.slice(1) : utf8
  }
  try {
    const gb = new TextDecoder('gb18030', { fatal: false }).decode(buf)
    if (/(交易时间|交易单号|交易订单号|收\/支)/.test(gb)) return gb
  } catch { /* ignore */ }
  return utf8
}

function parseCsvLine(line) {
  const cols = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1 }
      else if (ch === '"') inQuotes = false
      else cur += ch
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      cols.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  cols.push(cur.trim())
  return cols
}

export function parseOfficialBillCsv(bufOrStr, fileName = '') {
  const text = Buffer.isBuffer(bufOrStr) ? decodeCsvSmart(bufOrStr) : String(bufOrStr || '')
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  const headerIdx = lines.findIndex((l) => l.includes('交易时间') && (l.includes('收/支') || l.includes('金额')))
  if (headerIdx < 0) return { ok: false, error: '未识别到微信或支付宝账单 CSV 表头' }

  const headers = parseCsvLine(lines[headerIdx])
  const idxOf = (re) => headers.findIndex((h) => re.test(h))
  const iTime = idxOf(/^交易时间$/)
  const iDir = idxOf(/^收\/支$/)
  const iAmt = idxOf(/^金额/)
  const iParty = idxOf(/^交易对方$/)
  const iGoods = idxOf(/^(商品|商品说明)$/)
  const iCat = idxOf(/^(交易分类|交易类型)$/)
  const iStatus = idxOf(/^(交易状态|当前状态)$/)
  const iOrder = idxOf(/^(交易订单号|交易单号)$/)
  const iPay = idxOf(/^(收\/付款方式|支付方式)$/)

  const isWechat = headers.some((h) => /金额\(元\)|当前状态|交易单号/.test(h)) || /微信/.test(fileName)
  const source = isWechat ? 'wechat_csv' : 'alipay_csv'
  const items = []

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i])
    if (cols.length < 4) continue
    const rawTime = iTime >= 0 ? cols[iTime] : ''
    const rawDir = iDir >= 0 ? cols[iDir] : ''
    const rawAmt = iAmt >= 0 ? cols[iAmt] : ''
    const rawStatus = iStatus >= 0 ? cols[iStatus] : ''
    if (!rawTime || !rawAmt) continue
    if (rawStatus && SKIP_BILL_STATUS_RE.test(rawStatus)) continue
    if (/不计收支|中性交易|\//.test(rawDir) && !/收入|支出/.test(rawDir)) continue

    const direction = rawDir.includes('收入') ? 'income' : (rawDir.includes('支出') ? 'expense' : '')
    if (!direction) continue
    const amount = roundMoney(Number(String(rawAmt).replace(/[¥￥,\s+]/g, '').replace(/^-/, '')))
    if (!Number.isFinite(amount) || amount <= 0) continue

    const party = iParty >= 0 ? cols[iParty] : ''
    const goods = iGoods >= 0 ? cols[iGoods] : ''
    const rawCat = iCat >= 0 ? cols[iCat] : ''
    const orderId = iOrder >= 0 ? cols[iOrder].replace(/^['"`\t]+|['"`\t]+$/g, '').trim() : ''
    const payWay = iPay >= 0 ? cols[iPay] : ''
    const title = [party, goods && goods !== '/' && goods !== party ? goods : ''].filter(Boolean).join(' - ').slice(0, 100) || rawCat || '账单记录'
    const occMs = Date.parse(rawTime.replace(/\//g, '-'))
    const occurredAt = Number.isFinite(occMs) ? occMs : Date.now()
    const account = /银行|储蓄卡|信用卡/.test(payWay) ? 'bank' : (isWechat ? 'wechat' : 'alipay')
    const sourceRef = orderId
      ? `${source}:${orderId}`
      : `${source}:${createHash('sha1').update(`${rawTime}_${amount}_${title}`).digest('hex').slice(0, 16)}`

    items.push({
      direction,
      amount,
      category: guessCategory(title, rawCat, direction),
      title,
      account,
      occurredAt,
      source,
      sourceRef,
      note: payWay ? `支付方式：${payWay}` : ''
    })
  }
  return { ok: true, source, items }
}

export function importBillCsvFiles(db, { filePath = '', downloadsDir = '' } = {}) {
  const targets = []
  if (filePath) {
    if (!fs.existsSync(filePath)) return { ok: false, error: `文件不存在：${filePath}` }
    targets.push(filePath)
  } else {
    const dir = downloadsDir || path.join(os.homedir(), 'Downloads')
    try {
      if (fs.existsSync(dir)) {
        const cutoff = Date.now() - 30 * 86400_000
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.csv')) continue
          if (!/(alipay_record|支付宝|微信支付账单|wechat)/i.test(ent.name)) continue
          const abs = path.join(dir, ent.name)
          const st = fs.statSync(abs)
          if (st.mtimeMs >= cutoff) targets.push(abs)
        }
      }
    } catch { /* ignore */ }
  }

  let added = 0
  let skippedDup = 0
  const importedFiles = []
  for (const abs of targets) {
    try {
      const buf = fs.readFileSync(abs)
      const parsed = parseOfficialBillCsv(buf, path.basename(abs))
      if (!parsed.ok) continue
      let fileAdded = 0
      for (const item of parsed.items) {
        const ins = insertTransaction(db, { ...item, updateBalance: false })
        if (ins.ok && !ins.duplicate) { added += 1; fileAdded += 1 }
        else if (ins.duplicate) skippedDup += 1
      }
      importedFiles.push({ file: path.basename(abs), source: parsed.source, parsed: parsed.items.length, added: fileAdded })
    } catch { /* skip unreadable */ }
  }
  return { ok: true, filesChecked: targets.length, importedFiles, added, skippedDup }
}

/* ======================== 4. Webhook 通知解析 ======================== */

export function parseNotificationWebhookText(rawText = '', appHint = '') {
  const text = String(rawText || '').trim()
  if (!text) return null
  const amtM = /(?:支出|消费|付款|支付|扣款|转出|收入|入账|到账|收款|转入|退款)[^\d¥￥]{0,8}[¥￥]?\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text)
    || /[¥￥]\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(text)
    || /(\d+(?:\.\d{1,2}))\s*元/.exec(text)
  if (!amtM) return null
  const amount = roundMoney(Number(amtM[1].replace(/,/g, '')))
  if (!Number.isFinite(amount) || amount <= 0) return null
  const isIncome = /(收入|入账|到账|收款|转入|退款|工资|收益)/.test(text)
  const direction = isIncome ? 'income' : 'expense'
  const account = /支付宝|alipay|花呗|余额宝/i.test(`${appHint} ${text}`)
    ? 'alipay'
    : /微信|wechat/i.test(`${appHint} ${text}`)
      ? 'wechat'
      : /银行|招行|工行|建行|农行|中行|信用卡|储蓄卡/.test(`${appHint} ${text}`)
        ? 'bank'
        : 'alipay'
  const cleanTitle = text.replace(/\s+/g, ' ').slice(0, 60)
  return { direction, amount, account, title: cleanTitle, category: guessCategory(cleanTitle, '', direction) }
}

/* ======================== 5. 汇总统计与 Obsidian 月报导出 ======================== */

export function setAccountBalance(db, { account, balance } = {}) {
  const bal = roundMoney(Number(balance))
  if (!Number.isFinite(bal)) return { ok: false, error: '请提供有效的余额数字' }
  const accId = resolveAccountIdByName(db, account, '')
  if (!accId) return { ok: false, error: `未找到账户：${account}` }
  db.prepare('UPDATE accounts SET balance = ?, updated_at = ? WHERE id = ?').run(bal, Date.now(), accId)
  const accounts = db.prepare('SELECT id, name, type, ROUND(balance, 2) AS balance FROM accounts ORDER BY id').all()
  const totalAssets = roundMoney(accounts.reduce((s, a) => s + Number(a.balance || 0), 0))
  return { ok: true, accountId: accId, accounts, totalAssets }
}

export function queryFinanceSummary(db, { month = '', startDate = '', endDate = '', category = '', account = '', direction = '', q = '', recentLimit = 15 } = {}) {
  let sDate = String(startDate || '').trim()
  let eDate = String(endDate || '').trim()
  const targetMonth = String(month || '').trim() || (!sDate && !eDate ? formatMonthYm(Date.now()) : '')

  if (targetMonth && /^\d{4}-\d{2}$/.test(targetMonth)) {
    sDate = `${targetMonth}-01`
    eDate = `${targetMonth}-31`
  }

  const baseWhere = ['deleted_at = 0']
  const baseParams = []
  if (sDate) { baseWhere.push('occurred_date >= ?'); baseParams.push(sDate) }
  if (eDate) { baseWhere.push('occurred_date <= ?'); baseParams.push(eDate) }

  const where = [...baseWhere]
  const params = [...baseParams]
  if (category) { where.push('category LIKE ?'); params.push(`%${String(category).trim()}%`) }
  if (account) {
    const accId = resolveAccountIdByName(db, account, '')
    if (accId) { where.push('(account_id = ? OR target_account_id = ?)'); params.push(accId, accId) }
  }
  const cleanDir = String(direction || '').trim().toLowerCase()
  if (cleanDir === 'expense' || cleanDir === 'income' || cleanDir === 'transfer') {
    where.push('direction = ?')
    params.push(cleanDir)
  }
  const cleanQ = String(q || '').trim()
  if (cleanQ) {
    const like = `%${cleanQ}%`
    where.push('(title LIKE ? OR category LIKE ? OR note LIKE ?)')
    params.push(like, like, like)
  }

  const whereSql = where.join(' AND ')
  const totals = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN direction = 'expense' THEN amount ELSE 0 END), 0) AS totalExpense,
      COALESCE(SUM(CASE WHEN direction = 'income' THEN amount ELSE 0 END), 0) AS totalIncome,
      COUNT(*) AS txCount
    FROM transactions WHERE ${whereSql}
  `).get(...params)

  const byCategory = db.prepare(`
    SELECT category, direction, ROUND(SUM(amount), 2) AS total, COUNT(*) AS count
    FROM transactions
    WHERE ${whereSql} AND direction IN ('expense','income')
    GROUP BY category, direction
    ORDER BY total DESC
    LIMIT 15
  `).all(...params)

  const lim = Math.max(1, Math.min(200, Number(recentLimit) || 15))
  const recent = db.prepare(`
    SELECT t.id, t.direction, t.amount, t.category, t.title, t.account_id AS accountId, a.name AS accountName,
           t.occurred_date AS date, t.occurred_at AS occurredAt, t.source, t.note
    FROM transactions t
    LEFT JOIN accounts a ON a.id = t.account_id
    WHERE ${where.map((w) => w.replace(/\b(deleted_at|occurred_date|category|account_id|target_account_id|direction|title|note)\b/g, 't.$1')).join(' AND ')}
    ORDER BY t.occurred_at DESC, t.created_at DESC
    LIMIT ?
  `).all(...params, lim)

  const accounts = db.prepare('SELECT id, name, type, ROUND(balance, 2) AS balance FROM accounts ORDER BY id').all()
  const totalAssets = roundMoney(accounts.reduce((sum, a) => sum + Number(a.balance || 0), 0))
  const alipayMeta = db.prepare("SELECT value FROM sync_meta WHERE key = 'alipay_month_stats'").get()
  const lastSyncMeta = db.prepare("SELECT value FROM sync_meta WHERE key = 'last_sync_at'").get()
  const wxBalDetailMeta = db.prepare("SELECT value FROM sync_meta WHERE key = 'wechat_balance_detail'").get()
  let wechatBalanceDetail = null
  if (wxBalDetailMeta && wxBalDetailMeta.value) {
    try { wechatBalanceDetail = JSON.parse(wxBalDetailMeta.value) } catch { /* ignore */ }
  }

  return {
    ok: true,
    period: targetMonth || `${sDate || '起'} ~ ${eDate || '今'}`,
    totalExpense: roundMoney(totals.totalExpense),
    totalIncome: roundMoney(totals.totalIncome),
    netBalance: roundMoney(Number(totals.totalIncome) - Number(totals.totalExpense)),
    txCount: Number(totals.txCount || 0),
    byCategory,
    recent,
    accounts,
    totalAssets,
    ...(wechatBalanceDetail ? { wechatBalanceDetail } : {}),
    ...(lastSyncMeta && lastSyncMeta.value ? { lastSyncAt: Number(lastSyncMeta.value) || 0 } : {}),
    ...(alipayMeta && alipayMeta.value ? { alipayAppMonthStats: alipayMeta.value } : {})
  }
}

export function exportFinanceMonthToObsidian(db, { month = '', vaultPath = '' } = {}) {
  const vault = resolveObsidianVaultPath(vaultPath)
  if (!vault) return { ok: false, error: '未检测到 Obsidian 笔记库路径' }
  const ym = String(month || '').trim() || formatMonthYm(Date.now())
  const sum = queryFinanceSummary(db, { month: ym, recentLimit: 120 })
  const relPath = `财务/${ym} 账单.md`
  const absPath = path.join(vault, '财务', `${ym} 账单.md`)
  fs.mkdirSync(path.dirname(absPath), { recursive: true })

  const catLines = sum.byCategory
    .filter((c) => c.direction === 'expense')
    .map((c) => `| ${c.category} | ¥${Number(c.total).toFixed(2)} | ${c.count} 笔 |`)
  const wxDet = sum.wechatBalanceDetail
  const accLines = sum.accounts.map((a) => {
    if (a.id === 'wechat' && wxDet && Number.isFinite(wxDet.lingqian) && Number.isFinite(wxDet.lingqiantong)) {
      return `- **${a.name}**：¥${Number(a.balance).toFixed(2)}（零钱 ¥${Number(wxDet.lingqian).toFixed(2)} + 零钱通 ¥${Number(wxDet.lingqiantong).toFixed(2)}）`
    }
    return `- **${a.name}**：¥${Number(a.balance).toFixed(2)}`
  })
  const txLines = sum.recent.slice(0, 100).map((t) => {
    const sign = t.direction === 'income' ? '+' : '-'
    return `| ${t.date} | ${t.title.replace(/\|/g, '/')} | ${t.category} | ${t.accountName || t.accountId} | ${sign}¥${Number(t.amount).toFixed(2)} |`
  })

  const md = [
    `# ${ym} 个人收支账单`,
    '',
    `> 自动同步时间：${new Date().toLocaleString('zh-CN')} #财务 #账单`,
    '',
    '## 月度概览',
    `- **本月支出**：¥${sum.totalExpense.toFixed(2)}`,
    `- **本月收入**：¥${sum.totalIncome.toFixed(2)}`,
    `- **本月净结余**：¥${sum.netBalance.toFixed(2)}`,
    `- **记录笔数**：${sum.txCount} 笔`,
    '',
    '## 账户余额快照',
    ...accLines,
    `- **合计净资产**：¥${sum.totalAssets.toFixed(2)}`,
    '',
    '## 支出分类排行',
    '| 分类 | 金额 | 笔数 |',
    '| --- | ---: | ---: |',
    ...(catLines.length ? catLines : ['| 暂无支出 | ¥0.00 | 0 笔 |']),
    '',
    '## 近期流水明细',
    '| 日期 | 摘要 | 分类 | 账户 | 金额 |',
    '| --- | --- | --- | --- | ---: |',
    ...(txLines.length ? txLines : ['| - | 暂无记录 | - | - | - |']),
    ''
  ].join('\n')

  fs.writeFileSync(absPath, md, 'utf8')
  return { ok: true, path: relPath, absPath, totalExpense: sum.totalExpense, totalIncome: sum.totalIncome }
}

/* ======================== 5b. 手机无线 ADB + WinRT OCR 同步支付宝 & 微信真实钱包余额 ======================== */

const ALIPAY_ASSETS_URI = 'alipays://platformapi/startapp?appId=20000243'
const BALANCE_OCR_REMOTE = '/sdcard/dsh_bal_ocr.png'

function normalizeOcrAmount(raw) {
  const s = String(raw || '').replace(/\s+/g, '')
  if (!s || /\*{2,}/.test(s)) return { hidden: /\*{2,}/.test(s), value: null }
  // 先剔除收益率/七日年化百分比（如「收益率1.45%」「七日年化1.82％」），防止被误识别为余额
  const cleaned = s.replace(/(?:近?七日年化|收益率|年化收益|年化)?[+-]?\d+(?:[．·。.]\d+)?[%％]/g, '')
  const norm = cleaned.replace(/[，,]/g, '').replace(/[．·。]/g, '.')
  const m = /[¥￥]\s*(\d+(?:\.\d{1,2})?)/.exec(norm) || /(\d+(?:\.\d{1,2})?)/.exec(norm)
  if (!m) return { hidden: false, value: null }
  const num = roundMoney(Number(m[1]))
  return { hidden: false, value: Number.isFinite(num) ? num : null }
}

/**
 * 在 WinRT OCR 行（含词级 BoundingRect）中定位精确点击目标：
 * 解决底部导航栏「微信 通讯录 发现 我」或服务页「收付款 钱包」被 OCR 合并成同一行导致整行精确匹配失败的问题。
 */
export function findOcrTapTarget(lines = [], targetText = '', { minY = 0, maxY = 999999 } = {}) {
  const target = String(targetText || '').replace(/\s+/g, '')
  if (!target) return null
  const list = Array.isArray(lines) ? lines : []

  // 1) 优先整行精确匹配
  for (const l of list) {
    if (!l) continue
    const y1 = Number(l.y1) || 0
    if (y1 < minY || y1 > maxY) continue
    const clean = String(l.text || '').replace(/\s+/g, '')
    if (clean === target) {
      return { text: target, x1: Number(l.x1) || 0, y1, x2: Number(l.x2) || 0, y2: Number(l.y2) || 0 }
    }
  }

  // 2) 词级子串精确匹配（拼接连续词的 BoundingRect，适配合并行如「微信 通讯录 发现 我」「收付款 钱包」）
  for (const l of list) {
    if (!l) continue
    const y1 = Number(l.y1) || 0
    if (y1 < minY || y1 > maxY) continue
    const cleanLine = String(l.text || '').replace(/\s+/g, '')
    if (!cleanLine.includes(target)) continue
    const words = Array.isArray(l.words) ? l.words.filter((w) => w && String(w.text || '').trim()) : []
    if (words.length) {
      for (let i = 0; i < words.length; i++) {
        let acc = ''
        let x1 = Infinity
        let wy1 = Infinity
        let x2 = 0
        let wy2 = 0
        for (let j = i; j < words.length && acc.length < target.length + 2; j++) {
          const wt = String(words[j].text || '').replace(/\s+/g, '')
          acc += wt
          x1 = Math.min(x1, Number(words[j].x1) || 0)
          wy1 = Math.min(wy1, Number(words[j].y1) || 0)
          x2 = Math.max(x2, Number(words[j].x2) || 0)
          wy2 = Math.max(wy2, Number(words[j].y2) || 0)
          if (acc === target) {
            return { text: target, x1, y1: wy1, x2, y2: wy2 }
          }
          if (!target.startsWith(acc)) break
        }
      }
    }
    // 3) 无词级坐标时按字符在整行中的相对位置线性估算点击框
    const idx = cleanLine.indexOf(target)
    const lx1 = Number(l.x1) || 0
    const lx2 = Number(l.x2) || lx1
    const span = Math.max(1, lx2 - lx1)
    const startRatio = idx / Math.max(1, cleanLine.length)
    const endRatio = (idx + target.length) / Math.max(1, cleanLine.length)
    return {
      text: target,
      x1: Math.round(lx1 + span * startRatio),
      y1,
      x2: Math.round(lx1 + span * endRatio),
      y2: Number(l.y2) || y1
    }
  }
  return null
}

export function parseAlipayAssetsOcr(lines = []) {
  const list = (Array.isArray(lines) ? lines : [])
    .map((l) => ({
      text: String((l && l.text) || '').replace(/\s+/g, ''),
      x1: Number(l && l.x1) || 0,
      y1: Number(l && l.y1) || 0,
      x2: Number(l && l.x2) || 0,
      y2: Number(l && l.y2) || 0
    }))
    .filter((l) => l.text)
    .sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1)

  const anchor = list.find((l) => /我的资产|总资产（元）|总资产\(元\)|总资产|资产总览/.test(l.text))
  if (!anchor) return { ok: false, reason: '未识别到支付宝总资产卡片' }

  const below = list.filter((l) => (
    l.y1 >= anchor.y1 + 12
    && l.y1 <= anchor.y1 + 210
    && l.x1 <= anchor.x2 + 120
    && (l.x2 === 0 || l.x2 >= anchor.x1 - 80)
    && !l.text.startsWith('+')
  ))
  for (const cand of below) {
    const parsed = normalizeOcrAmount(cand.text)
    if (parsed.hidden) return { ok: false, hidden: true, reason: '支付宝总资产已隐藏（****），请点开小眼睛后重试' }
    if (parsed.value !== null) {
      return { ok: true, balance: parsed.value, raw: cand.text }
    }
  }
  return { ok: false, reason: '未能从支付宝总资产页解析出金额' }
}

export function parseWechatWalletOcr(lines = []) {
  const rawList = Array.isArray(lines) ? lines : []
  const list = rawList
    .map((l) => ({
      text: String((l && l.text) || '').replace(/\s+/g, ''),
      x1: Number(l && l.x1) || 0,
      y1: Number(l && l.y1) || 0,
      x2: Number(l && l.x2) || 0,
      y2: Number(l && l.y2) || 0,
      words: Array.isArray(l && l.words) ? l.words : []
    }))
    .filter((l) => l.text)
    .sort((a, b) => a.y1 - b.y1 || a.x1 - b.x1)

  // 优先场景 B：微信「钱包」内页（同时含「零钱」与「零钱通」，精确读出两项并合计）
  const lqAnchor = list.find((l) => /(?:^|[^\u4e00-\u9fa5])零钱(?!通)/.test(l.text) && !/零钱明细|零钱充值|零钱提现/.test(l.text))
  const lqtAnchor = list.find((l) => /(?:^|[^\u4e00-\u9fa5])零钱通/.test(l.text) && !/转入零钱通|收益发放/.test(l.text))
  if (lqAnchor || lqtAnchor) {
    const extractRowAmount = (anc, labelRe) => {
      if (!anc) return { found: false, hidden: false, value: null }
      // 1) 同行粘连：如「零钱¥402.91」或「零钱通 收益率1.45% ¥3,500.00」
      const mLabel = labelRe.exec(anc.text)
      const inlineRest = mLabel ? anc.text.slice(mLabel.index + mLabel[0].length) : ''
      if (inlineRest) {
        const cleanedInline = inlineRest.replace(/(?:近?七日年化|收益率|年化收益|年化)?[+-]?\d+(?:[．·。.]\d+)?[%％]/g, '')
        if (/[¥￥]\s*\d|\*{2,}|^\d[\d,，]*(?:[．·。.]\d{1,2})?$/.test(cleanedInline)) {
          const p = normalizeOcrAmount(cleanedInline)
          if (p.hidden) return { found: true, hidden: true, value: null }
          if (p.value !== null) return { found: true, hidden: false, value: p.value }
        }
      }
      // 2) 同水平带右侧独立文本块（先剥离百分比标签，优先最右侧带 ¥ 的金额）
      const rowCands = list.filter((l) => (
        l !== anc
        && Math.abs(l.y1 - anc.y1) <= 95
        && l.x1 >= anc.x1 - 20
      )).sort((a, b) => {
        const ay = /[¥￥]/.test(a.text) ? 0 : 1
        const by = /[¥￥]/.test(b.text) ? 0 : 1
        if (ay !== by) return ay - by
        return b.x1 - a.x1
      })
      for (const rc of rowCands) {
        const cleaned = rc.text.replace(/(?:近?七日年化|收益率|年化收益|年化)?[+-]?\d+(?:[．·。.]\d+)?[%％]/g, '')
        if (!cleaned || /转入|开通|立即|明细/.test(cleaned)) continue
        if (!/[¥￥]\s*\d|^\d[\d,，]*(?:[．·。.]\d{1,2})?$|\*{2,}/.test(cleaned)) continue
        const p = normalizeOcrAmount(cleaned)
        if (p.hidden) return { found: true, hidden: true, value: null }
        if (p.value !== null) return { found: true, hidden: false, value: p.value }
      }
      return { found: false, hidden: false, value: null }
    }

    const lqRes = extractRowAmount(lqAnchor, /零钱(?!通)/)
    const lqtRes = extractRowAmount(lqtAnchor, /零钱通/)
    if (lqRes.hidden || lqtRes.hidden) {
      return { ok: false, hidden: true, reason: '微信钱包余额已隐藏（****），请取消隐藏后重试' }
    }
    if (lqRes.found || lqtRes.found) {
      const lingqian = lqRes.found ? lqRes.value : 0
      const lingqiantong = lqtRes.found ? lqtRes.value : 0
      return {
        ok: true,
        balance: roundMoney(lingqian + lingqiantong),
        lingqian,
        lingqiantong,
        hasLingqiantong: lqtRes.found,
        page: 'wallet'
      }
    }
  }

  // 场景 A：微信「服务」页（顶部绿色卡展示「收付款」「钱包」，支持两词被合并成同一 OCR 行；调用方据此点击「钱包」进入内页补读零钱通）
  const walletAnchor = findOcrTapTarget(rawList, '钱包', { minY: 0, maxY: 1300 })
  if (walletAnchor) {
    const below = list.filter((l) => (
      l.y1 >= walletAnchor.y1 + 12
      && l.y1 <= walletAnchor.y1 + 210
      && l.x1 >= walletAnchor.x1 - 180
      && l.x1 <= walletAnchor.x2 + 160
    ))
    for (const cand of below) {
      const parsed = normalizeOcrAmount(cand.text)
      if (parsed.hidden) return { ok: false, hidden: true, reason: '微信钱包余额已隐藏（****），请取消隐藏后重试' }
      if (parsed.value !== null && /[¥￥\d]/.test(cand.text)) {
        return {
          ok: true,
          balance: parsed.value,
          lingqian: parsed.value,
          lingqiantong: null,
          walletAnchor,
          raw: cand.text,
          page: 'services'
        }
      }
    }
  }

  return { ok: false, reason: '当前页面未识别到微信钱包余额' }
}

async function runWinRtOcrOnPng(pngPath) {
  if (process.platform !== 'win32') return []
  const escaped = String(pngPath).replace(/'/g, "''")
  const ps = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '[void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]',
    '[void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]',
    '[void][Windows.Media.Ocr.OcrEngine,Windows.Media.Ocr,ContentType=WindowsRuntime]',
    "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    'function Await($op, $t) { $m = $asTaskGeneric.MakeGenericMethod($t); $task = $m.Invoke($null, @($op)); $task.Wait(); $task.Result }',
    `$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync('${escaped}')) ([Windows.Storage.StorageFile])`,
    '$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    '$dec = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '$bmp = Await ($dec.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '$eng = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    '$res = Await ($eng.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])',
    '$out = @()',
    'foreach ($line in $res.Lines) {',
    '  $ws = @($line.Words)',
    '  if ($ws.Count -eq 0) { continue }',
    '  $x1 = [int]$ws[0].BoundingRect.X; $y1 = [int]$ws[0].BoundingRect.Y',
    '  $last = $ws[$ws.Count - 1].BoundingRect',
    '  $x2 = [int]($last.X + $last.Width); $y2 = [int]($last.Y + $last.Height)',
    '  $wList = @()',
    '  foreach ($w in $ws) {',
    '    $br = $w.BoundingRect',
    '    $wList += [PSCustomObject]@{ text = $w.Text; x1 = [int]$br.X; y1 = [int]$br.Y; x2 = [int]($br.X + $br.Width); y2 = [int]($br.Y + $br.Height) }',
    '  }',
    '  $out += [PSCustomObject]@{ text = $line.Text; x1 = $x1; y1 = $y1; x2 = $x2; y2 = $y2; words = $wList }',
    '}',
    '$out | ConvertTo-Json -Depth 4 -Compress'
  ].join('\n')
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-Command', ps], {
    timeout: 10_000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  })
  const raw = String(stdout || '').trim()
  if (!raw) return []
  const parsed = JSON.parse(raw)
  return Array.isArray(parsed) ? parsed : [parsed]
}

async function captureAndOcrPhoneScreen(runAdb, serial, customRunOcr = null) {
  if (typeof customRunOcr === 'function') {
    return await customRunOcr(serial)
  }
  const tmpPng = path.join(os.tmpdir(), `dsh_bal_${Date.now()}_${randomBytes(3).toString('hex')}.png`)
  try {
    await runAdb(['-s', serial, 'shell', 'screencap', '-p', BALANCE_OCR_REMOTE], 8000)
    await runAdb(['-s', serial, 'pull', BALANCE_OCR_REMOTE, tmpPng], 8000)
    if (!fs.existsSync(tmpPng) || fs.statSync(tmpPng).size < 2048) return []
    return await runWinRtOcrOnPng(tmpPng)
  } finally {
    try { fs.rmSync(tmpPng, { force: true }) } catch { /* ignore */ }
  }
}

export async function syncWalletBalancesViaAdb(db, {
  adbPath = '',
  phoneConfigFile = '',
  runAdb: customRunAdb = null,
  runOcr: customRunOcr = null
} = {}) {
  const adbBin = customRunAdb ? (adbPath || 'adb') : resolveAdbBinary(adbPath, phoneConfigFile)
  if (!adbBin) return { ok: false, skipped: true, reason: '未检测到本地 ADB' }

  const runAdb = customRunAdb || (async (args, timeoutMs = 12_000) => {
    const { stdout, stderr } = await execFileAsync(adbBin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
    return { stdout: String(stdout || ''), stderr: String(stderr || '') }
  })

  const phoneState = await checkPhoneReadyForFinance({ adbPath, phoneConfigFile, runAdb, wakeIfAsleep: true })
  if (!phoneState.connected) {
    return { ok: false, skipped: true, phoneOffline: true, reason: phoneState.message }
  }
  if (phoneState.locked) {
    return { ok: false, skipped: true, screenLocked: true, reason: phoneState.message }
  }
  const serial = phoneState.serial

  const out = { ok: true, alipay: { ok: false }, wechat: { ok: false } }
  const waitMs = (ms) => (customRunAdb ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)))

  // 1) 支付宝总资产页（余额 + 余额宝；若从账单页重建主 Activity 丢掉深链则热态补发一次）
  try {
    await runAdb(['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', ALIPAY_ASSETS_URI], 8000)
    await waitMs(2500)
    let aliLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
    let aliParsed = parseAlipayAssetsOcr(aliLines)
    if (!aliParsed.ok && !aliParsed.hidden && !customRunAdb) {
      // 若支付宝主界面重启吞掉了深链（停留在首页/我的），热态再发一次总资产深链并重试 OCR
      await runAdb(['-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', ALIPAY_ASSETS_URI], 8000).catch(() => {})
      await waitMs(2100)
      aliLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
      aliParsed = parseAlipayAssetsOcr(aliLines)
    }
    if (aliParsed.ok && Number.isFinite(aliParsed.balance)) {
      setAccountBalance(db, { account: 'alipay', balance: aliParsed.balance })
      db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)').run('alipay_balance_at', String(Date.now()), Date.now())
      out.alipay = { ok: true, balance: aliParsed.balance }
    } else {
      out.alipay = { ok: false, reason: aliParsed.reason || '未识别到支付宝余额' }
    }
  } catch (err) {
    out.alipay = { ok: false, reason: String((err && err.message) || err) }
  }

  // 2) 微信「钱包」内页（必须点进「钱包」才能同时读到「零钱」+「零钱通」；进不去时回落使用服务页的零钱）
  try {
    await runAdb(['-s', serial, 'shell', 'am', 'start', '-n', 'com.tencent.mm/.ui.LauncherUI'], 8000)
    await waitMs(1600)
    let wxLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
    let wxParsed = parseWechatWalletOcr(wxLines)
    let serviceFallback = (wxParsed.ok && wxParsed.page === 'services') ? wxParsed : null

    const findWechatMeTab = (arr) => {
      const direct = findOcrTapTarget(arr, '我', { minY: 1950 })
      if (direct) return direct
      // 若底部导航栏「微信/通讯录/发现」可见但「我」被小红点遮挡，按 4 等分底栏推算最右侧「我」坐标
      const sibling = findOcrTapTarget(arr, '发现', { minY: 1950 })
        || findOcrTapTarget(arr, '通讯录', { minY: 1950 })
        || findOcrTapTarget(arr, '微信', { minY: 1950 })
      if (sibling) {
        const y = Math.round((sibling.y1 + sibling.y2) / 2)
        return { text: '我', x1: 1010, y1: y - 20, x2: 1110, y2: y + 20 }
      }
      return null
    }
    const isWechatMainTabsVisible = (arr) => Boolean(
      findOcrTapTarget(arr, '我', { minY: 1950 })
      || findOcrTapTarget(arr, '发现', { minY: 1950 })
      || findOcrTapTarget(arr, '通讯录', { minY: 1950 })
    )
    const tapItem = async (item, delayMs = 1100) => {
      if (!item) return false
      const cx = Math.round(((Number(item.x1) || 0) + (Number(item.x2) || Number(item.x1) || 0)) / 2)
      const cy = Math.round(((Number(item.y1) || 0) + (Number(item.y2) || Number(item.y1) || 0)) / 2)
      if (cx > 0 && cy > 0) {
        await runAdb(['-s', serial, 'shell', 'input', 'tap', String(cx), String(cy)], 5000)
        await waitMs(delayMs)
        return true
      }
      return false
    }

    // 若尚未在「钱包」内页且未隐藏，依次导航：主页 → 我 → 服务 → 钱包
    if (!(wxParsed.ok && wxParsed.page === 'wallet') && !wxParsed.hidden) {
      if (!serviceFallback) {
        // 仅当既看不到底栏四键也看不到「服务」时才按返回（防止在微信主界面误按返回退出微信！）
        if (!isWechatMainTabsVisible(wxLines) && !findOcrTapTarget(wxLines, '服务')) {
          await runAdb(['-s', serial, 'shell', 'input', 'keyevent', '4'], 4000).catch(() => {})
          await waitMs(950)
          wxLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
          wxParsed = parseWechatWalletOcr(wxLines)
          if (wxParsed.ok && wxParsed.page === 'services') serviceFallback = wxParsed
        }

        if (!serviceFallback && !(wxParsed.ok && wxParsed.page === 'wallet') && !wxParsed.hidden) {
          const meTab = findWechatMeTab(wxLines)
          if (meTab && !findOcrTapTarget(wxLines, '服务')) {
            await tapItem(meTab, 1000)
            wxLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
          }
          const svcItem = findOcrTapTarget(wxLines, '服务')
          if (svcItem) {
            await tapItem(svcItem, 1400)
            wxLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
            wxParsed = parseWechatWalletOcr(wxLines)
            if (wxParsed.ok && wxParsed.page === 'services') serviceFallback = wxParsed
          }
        }
      }

      // 已在「服务」页时，再点击一次「钱包」进入内页同时读取「零钱 + 零钱通」
      const walletBtn = (serviceFallback && serviceFallback.walletAnchor)
        || findOcrTapTarget(wxLines, '钱包', { minY: 0, maxY: 1300 })
      if (!(wxParsed.ok && wxParsed.page === 'wallet') && !wxParsed.hidden && walletBtn) {
        const tapped = await tapItem(walletBtn, 1500)
        if (tapped) {
          const walletLines = await captureAndOcrPhoneScreen(runAdb, serial, customRunOcr)
          const walletParsed = parseWechatWalletOcr(walletLines)
          if (walletParsed.ok && walletParsed.page === 'wallet') {
            wxParsed = walletParsed
          } else if (walletParsed.hidden) {
            wxParsed = walletParsed
          } else if (serviceFallback) {
            // 钱包页可能设置了独立手势/指纹锁，回落保留服务页零钱并注明
            wxParsed = { ...serviceFallback, note: '未能进入钱包内页，当前仅同步到零钱' }
          }
        }
      }
    }

    if (wxParsed.ok && Number.isFinite(wxParsed.balance)) {
      const nowTs = Date.now()
      setAccountBalance(db, { account: 'wechat', balance: wxParsed.balance })
      db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)').run('wechat_balance_at', String(nowTs), nowTs)
      if (wxParsed.page === 'wallet') {
        db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)')
          .run('wechat_balance_detail', JSON.stringify({
            lingqian: wxParsed.lingqian,
            lingqiantong: wxParsed.lingqiantong,
            total: wxParsed.balance,
            updatedAt: nowTs
          }), nowTs)
      }
      out.wechat = {
        ok: true,
        balance: wxParsed.balance,
        ...(Number.isFinite(wxParsed.lingqian) ? { lingqian: wxParsed.lingqian } : {}),
        ...(Number.isFinite(wxParsed.lingqiantong) ? { lingqiantong: wxParsed.lingqiantong } : {}),
        page: wxParsed.page || 'wallet',
        ...(wxParsed.note ? { note: wxParsed.note } : {})
      }
    } else {
      out.wechat = { ok: false, reason: wxParsed.reason || '未识别到微信钱包余额' }
    }
  } catch (err) {
    out.wechat = { ok: false, reason: String((err && err.message) || err) }
  }

  out.ok = Boolean(out.alipay.ok || out.wechat.ok)
  return out
}

export async function syncAllFinanceSources({
  dbPath = '',
  csvFilePath = '',
  downloadsDir = '',
  pages = 3,
  syncAlipay = true,
  syncWechat = true,
  syncCsv = true,
  syncBalances = true,
  requirePhoneUnlocked = false,
  syncToObsidian = false,
  obsidianVaultPath = '',
  adbPath = '',
  phoneConfigFile = '',
  runAdb = null,
  runOcr = null,
  wechatReader = null
} = {}) {
  if (requirePhoneUnlocked && (syncAlipay || syncBalances)) {
    const phoneState = await checkPhoneReadyForFinance({ adbPath, phoneConfigFile, runAdb, wakeIfAsleep: true })
    if (!phoneState.connected || phoneState.locked) {
      return {
        ok: false,
        needsUnlock: true,
        phoneLocked: Boolean(phoneState.locked),
        phoneOffline: !phoneState.connected,
        error: phoneState.message
      }
    }
  }
  const db = openFinanceDb(dbPath)
  try {
    const wechat = syncWechat ? await syncWechatPayViaBridge(db, { wechatReader }) : { ok: true, skipped: true, added: 0 }
    const alipay = syncAlipay ? await syncAlipayViaAdb(db, { pages, adbPath, phoneConfigFile, runAdb }) : { ok: true, skipped: true, added: 0 }
    const csv = syncCsv ? importBillCsvFiles(db, { filePath: csvFilePath, downloadsDir }) : { ok: true, skipped: true, added: 0 }
    const balances = syncBalances
      ? await syncWalletBalancesViaAdb(db, { adbPath, phoneConfigFile, runAdb, runOcr })
      : { ok: true, skipped: true }
    const summary = queryFinanceSummary(db, { recentLimit: 10 })
    const obsidian = syncToObsidian ? exportFinanceMonthToObsidian(db, { vaultPath: obsidianVaultPath }) : null
    const totalAdded = Number(wechat.added || 0) + Number(alipay.added || 0) + Number(csv.added || 0)
    db.prepare('INSERT OR REPLACE INTO sync_meta(key, value, updated_at) VALUES(?, ?, ?)').run('last_sync_at', String(Date.now()), Date.now())
    return {
      ok: true,
      totalAdded,
      sources: { wechat, alipay, csv, balances },
      summary,
      ...(obsidian ? { obsidian } : {}),
      webhookToken: getOrCreateWebhookToken(db)
    }
  } finally {
    db.close()
  }
}

/* ======================== 6. AI 娘 4 个个人账本工具 ======================== */

export function buildJarvisFinanceTools({
  dbPath = '',
  obsidianVaultPath = '',
  adbPath = '',
  phoneConfigFile = '',
  runAdb = null,
  wechatReader = null
} = {}) {
  const recordTool = {
    name: 'finance_record',
    description:
      '记录一笔个人收入、支出或账户互转，或按 id 撤销删除误记的流水（自动更新对应账户余额）。用户随口说「瑞幸 18 微信」「发工资 15000 招行卡」「转 2000 到支付宝」「删掉刚才那笔」时调用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'delete'], description: 'add（默认，新增记录）或 delete（撤销删除）' },
        id: { type: 'string', description: '仅 action=delete 时必填：要撤销的记录 id' },
        direction: { type: 'string', enum: ['expense', 'income', 'transfer'], description: 'expense（支出）| income（收入）| transfer（账户互转）' },
        amount: { type: 'number', description: '金额（正数，单位元）' },
        title: { type: 'string', description: '消费商户或事项摘要（如 瑞幸生椰拿铁、12月工资）' },
        category: { type: 'string', description: '可选分类（留空自动归类：餐饮美食/交通出行/日用百货/数码软件/医疗健康/娱乐休闲/工资收入等）' },
        account: { type: 'string', description: '账户名（微信/支付宝/银行卡/现金等，默认微信）' },
        targetAccount: { type: 'string', description: '仅 direction=transfer 时必填：转入目标账户' },
        date: { type: 'string', description: '可选发生日期 YYYY-MM-DD（留空为今天）' },
        note: { type: 'string', description: '可选备注' }
      }
    },
    async execute(args) {
      const db = openFinanceDb(dbPath)
      try {
        const act = String(args?.action || 'add').trim().toLowerCase()
        if (act === 'delete') return deleteTransaction(db, args?.id)
        const dateStr = String(args?.date || '').trim()
        let occMs = Date.now()
        if (dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
          const parsed = Date.parse(`${dateStr}T12:00:00`)
          if (Number.isFinite(parsed)) occMs = parsed
        }
        const res = insertTransaction(db, {
          direction: args?.direction || 'expense',
          amount: args?.amount,
          category: args?.category || '',
          title: args?.title || '',
          account: args?.account || '微信',
          targetAccount: args?.targetAccount || '',
          occurredAt: occMs,
          source: 'manual',
          note: args?.note || '',
          updateBalance: true
        })
        if (!res.ok) return res
        const accounts = db.prepare('SELECT id, name, ROUND(balance, 2) AS balance FROM accounts').all()
        return { ...res, accounts }
      } finally {
        db.close()
      }
    }
  }

  const summaryTool = {
    name: 'finance_summary',
    description:
      '查询个人收支统计、支出分类排行、近期账单明细、各账户实时余额与总净资产；支持传 syncToObsidian=true 一键将月度账单汇总写入 Obsidian 笔记（财务/YYYY-MM 账单.md）。',
    parameters: {
      type: 'object',
      properties: {
        month: { type: 'string', description: '可选月份 YYYY-MM（默认本月）' },
        startDate: { type: 'string', description: '可选起始日期 YYYY-MM-DD' },
        endDate: { type: 'string', description: '可选结束日期 YYYY-MM-DD' },
        category: { type: 'string', description: '可选按分类筛选（如 餐饮）' },
        account: { type: 'string', description: '可选按账户筛选（如 微信 / 支付宝）' },
        recentLimit: { type: 'integer', description: '返回近期明细条数，默认 15，最大 50' },
        syncToObsidian: { type: 'boolean', description: '是否顺手把该月汇总表同步写入 Obsidian，默认 false' }
      }
    },
    async execute(args) {
      const db = openFinanceDb(dbPath)
      try {
        const res = queryFinanceSummary(db, args || {})
        if (args?.syncToObsidian) {
          res.obsidian = exportFinanceMonthToObsidian(db, { month: args?.month || '', vaultPath: obsidianVaultPath })
        }
        return res
      } finally {
        db.close()
      }
    }
  }

  const accountTool = {
    name: 'finance_account',
    description:
      '管理个人资金账户与余额校准：action="list" 查看各账户余额与总净资产；action="set_balance" 校准某账户当前真实余额（如「把微信余额校准为 1280 元」）；action="add" 新增账户（如 招商储蓄卡、花呗）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'set_balance', 'add'], description: 'list | set_balance | add' },
        account: { type: 'string', description: '账户名称（如 微信、支付宝、招商储蓄卡）' },
        balance: { type: 'number', description: '新余额或初始余额（单位元）' },
        type: { type: 'string', enum: ['ewallet', 'bank', 'credit', 'cash', 'invest'], description: '新增账户类型' }
      }
    },
    async execute(args) {
      const db = openFinanceDb(dbPath)
      try {
        const act = String(args?.action || 'list').trim().toLowerCase()
        const now = Date.now()
        if (act === 'add') {
          const name = String(args?.account || '').trim().slice(0, 32)
          if (!name) return { ok: false, error: '请提供新账户名称' }
          const id = `acc_${createHash('sha1').update(name).digest('hex').slice(0, 8)}`
          const bal = roundMoney(Number(args?.balance) || 0)
          db.prepare('INSERT OR REPLACE INTO accounts(id, name, type, balance, updated_at) VALUES(?, ?, ?, ?, ?)')
            .run(id, name, String(args?.type || 'bank'), bal, now)
        } else if (act === 'set_balance') {
          const bal = roundMoney(Number(args?.balance))
          if (!Number.isFinite(bal)) return { ok: false, error: '请提供有效的余额数字' }
          const accId = resolveAccountIdByName(db, args?.account, '')
          if (!accId) return { ok: false, error: `未找到账户：${args?.account}` }
          db.prepare('UPDATE accounts SET balance = ?, updated_at = ? WHERE id = ?').run(bal, now, accId)
        }
        const accounts = db.prepare('SELECT id, name, type, ROUND(balance, 2) AS balance FROM accounts ORDER BY id').all()
        const totalAssets = roundMoney(accounts.reduce((s, a) => s + Number(a.balance || 0), 0))
        return { ok: true, accounts, totalAssets }
      } finally {
        db.close()
      }
    }
  }

  const syncTool = {
    name: 'finance_sync',
    description:
      '一键自动同步更新个人账单：同时拉取①本机 PC 微信「微信支付」近期流水、②小米手机无线 ADB 支付宝「账单页」近期流水、③电脑「下载」目录（或指定路径）中的微信/支付宝官方 CSV 账单，自动去重入库并返回最新月度汇总。用户说「更新一下账单」「同步微信和支付宝账单」「导入这个账单 CSV」时调用。',
    parameters: {
      type: 'object',
      properties: {
        csvFilePath: { type: 'string', description: '可选：显式指定要导入的微信/支付宝账单 CSV 绝对路径' },
        pages: { type: 'integer', description: '支付宝账单页向下滚动扫描屏数，默认 3（约 15-20 笔）' },
        syncToObsidian: { type: 'boolean', description: '同步完是否顺手更新 Obsidian 月度账单笔记，默认 false' }
      }
    },
    async execute(args) {
      return syncAllFinanceSources({
        dbPath,
        csvFilePath: String(args?.csvFilePath || '').trim(),
        pages: Number(args?.pages) || 3,
        syncToObsidian: Boolean(args?.syncToObsidian),
        obsidianVaultPath,
        adbPath,
        phoneConfigFile,
        runAdb,
        wechatReader
      })
    }
  }

  return [recordTool, summaryTool, accountTool, syncTool]
}
