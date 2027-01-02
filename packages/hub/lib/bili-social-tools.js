/**
 * AI 娘专属 B 站刷流、读评、发评论与发动态工具（MIT，零外部 npm 依赖，零工作区污染）：
 * - 默认自动复用 ~/.dsh/dsh-bili-player/config.json 的已登录 biliCookie（也支持大屏配置独立小号 Cookie）
 * - 参考 surfcore 的 WBI 签名、评论/动态接口与防风控硬闸门（每日限额、最小发言间隔、同视频冷却、允许刷流时间窗）
 * - 所有配置持久化于 ~/.dsh/dsh-super-hub/bili-social-config.json，实时额度持久化于 bili-social-usage.json
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveObsidianVaultPath } from './obsidian-tools.js'

const PILOT_PERSONA_BRIDGE_KEY = Symbol.for('dsh.starshipPilotPersona')

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

export const DEFAULT_BILI_CONFIG_FILE = path.join(os.homedir(), '.dsh', 'dsh-super-hub', 'bili-social-config.json')
export const DEFAULT_BILI_USAGE_FILE = path.join(os.homedir(), '.dsh', 'dsh-super-hub', 'bili-social-usage.json')
export const DEFAULT_BILI_LOGS_FILE = path.join(os.homedir(), '.dsh', 'dsh-super-hub', 'bili-cruise-logs.json')
export const DEFAULT_BILI_PLAYER_CONFIG = path.join(os.homedir(), '.dsh', 'dsh-bili-player', 'config.json')

export const DEFAULT_BILI_SOCIAL_CONFIG = {
  enabled: true,
  cookieSource: 'bili_player', // 'bili_player' | 'custom'
  customCookie: '',
  model: {
    provider: '',
    model: '',
    effort: '',
  },
  browse: {
    defaultMode: 'rcmd', // 'rcmd' | 'following' | 'popular'
    timeWindowEnabled: true,
    windows: [{ start: '09:00', end: '23:30' }],
    autoBrowseEnabled: false,
    autoIntervalMin: 120,
    maxVideosPerRun: 5,
    skipChance: 0.2,
    saveDigestToObsidian: false,
  },
  preferences: {
    likeTopics: ['AI 工具', '科技评测', '动画', '日常vlog'],
    dislikeKeywords: ['带货', '擦边', '标题党', '纯搬运'],
  },
  interact: {
    allowComment: true,
    allowDynamic: true,
    allowLikeCoinFav: true,
    dynamicPrefix: '',
    commentMaxLen: 180,
  },
  limits: {
    dailyCommentLimit: 10,
    dailyDynamicLimit: 3,
    dailyLikeLimit: 20,
    minGapMinutes: 5,
    perVideoCooldownMinutes: 60,
  },
}

function clampNum(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

function normalizeStringList(arr, fallback = []) {
  if (typeof arr === 'string') {
    return arr
      .split(/[,，、\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 40)
  }
  if (!Array.isArray(arr)) return fallback.slice()
  return arr.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 40)
}

function normalizeTimeStr(raw, fallback) {
  const m = String(raw || '').trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return fallback
  const hh = Math.max(0, Math.min(24, Number(m[1])))
  const mm = hh === 24 ? 0 : Math.max(0, Math.min(59, Number(m[2])))
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

export function normalizeBiliSocialConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const b = src.browse && typeof src.browse === 'object' ? src.browse : {}
  const p = src.preferences && typeof src.preferences === 'object' ? src.preferences : {}
  const it = src.interact && typeof src.interact === 'object' ? src.interact : {}
  const lm = src.limits && typeof src.limits === 'object' ? src.limits : {}
  const md = src.model && typeof src.model === 'object' ? src.model : {}

  const rawWins = Array.isArray(b.windows) && b.windows.length
    ? b.windows
    : DEFAULT_BILI_SOCIAL_CONFIG.browse.windows
  const windows = rawWins
    .filter((w) => w && typeof w === 'object')
    .slice(0, 6)
    .map((w) => ({
      start: normalizeTimeStr(w.start, '09:00'),
      end: normalizeTimeStr(w.end, '23:30'),
    }))

  const mode = String(b.defaultMode || 'rcmd').trim()
  return {
    enabled: src.enabled !== false,
    cookieSource: src.cookieSource === 'custom' ? 'custom' : 'bili_player',
    customCookie: typeof src.customCookie === 'string' ? src.customCookie.trim() : '',
    model: {
      provider: String(md.provider || '').trim(),
      model: String(md.model || '').trim(),
      effort: String(md.effort || '').trim(),
    },
    browse: {
      defaultMode: mode === 'following' || mode === 'popular' ? mode : 'rcmd',
      timeWindowEnabled: b.timeWindowEnabled !== false,
      windows: windows.length ? windows : [{ start: '09:00', end: '23:30' }],
      autoBrowseEnabled: Boolean(b.autoBrowseEnabled),
      autoIntervalMin: Math.round(clampNum(b.autoIntervalMin, 15, 1440, 120)),
      maxVideosPerRun: Math.round(clampNum(b.maxVideosPerRun, 1, 20, 5)),
      skipChance: Math.round(clampNum(b.skipChance, 0, 0.8, 0.2) * 100) / 100,
      saveDigestToObsidian: Boolean(b.saveDigestToObsidian),
    },
    preferences: {
      likeTopics: normalizeStringList(p.likeTopics, DEFAULT_BILI_SOCIAL_CONFIG.preferences.likeTopics),
      dislikeKeywords: normalizeStringList(p.dislikeKeywords, DEFAULT_BILI_SOCIAL_CONFIG.preferences.dislikeKeywords),
    },
    interact: {
      allowComment: it.allowComment !== false,
      allowDynamic: it.allowDynamic !== false,
      allowLikeCoinFav: it.allowLikeCoinFav !== false,
      dynamicPrefix: String(it.dynamicPrefix || '').trim().slice(0, 40),
      commentMaxLen: Math.round(clampNum(it.commentMaxLen, 20, 500, 180)),
    },
    limits: {
      dailyCommentLimit: Math.round(clampNum(lm.dailyCommentLimit, 0, 100, 10)),
      dailyDynamicLimit: Math.round(clampNum(lm.dailyDynamicLimit, 0, 30, 3)),
      dailyLikeLimit: Math.round(clampNum(lm.dailyLikeLimit, 0, 200, 20)),
      minGapMinutes: Math.round(clampNum(lm.minGapMinutes, 0, 120, 5)),
      perVideoCooldownMinutes: Math.round(clampNum(lm.perVideoCooldownMinutes, 0, 1440, 60)),
    },
  }
}

export function readBiliSocialConfig(configFile = DEFAULT_BILI_CONFIG_FILE) {
  try {
    if (fs.existsSync(configFile)) {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))
      return normalizeBiliSocialConfig(raw)
    }
  } catch {
    /* fallback to defaults */
  }
  return normalizeBiliSocialConfig({})
}

export function saveBiliSocialConfig(patch = {}, configFile = DEFAULT_BILI_CONFIG_FILE) {
  const prev = readBiliSocialConfig(configFile)
  const merged = {
    ...prev,
    ...(patch || {}),
    model: { ...prev.model, ...((patch && patch.model) || {}) },
    browse: { ...prev.browse, ...((patch && patch.browse) || {}) },
    preferences: { ...prev.preferences, ...((patch && patch.preferences) || {}) },
    interact: { ...prev.interact, ...((patch && patch.interact) || {}) },
    limits: { ...prev.limits, ...((patch && patch.limits) || {}) },
  }
  // 保留原 customCookie，除非显式传入新值或明确要求清空
  if (patch && patch.clearCustomCookie) {
    merged.customCookie = ''
  } else if (!patch || typeof patch.customCookie !== 'string' || !patch.customCookie.trim()) {
    merged.customCookie = prev.customCookie
  }
  const normalized = normalizeBiliSocialConfig(merged)
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify(normalized, null, 2), 'utf8')
  return normalized
}

export function maskBiliSocialConfig(cfg) {
  const c = normalizeBiliSocialConfig(cfg)
  const hasCustomCookie = Boolean(c.customCookie && /SESSDATA=/i.test(c.customCookie))
  const { customCookie: _secret, ...rest } = c
  return { ...rest, hasCustomCookie }
}

function todayStr(nowMs = Date.now()) {
  const d = new Date(nowMs)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function readBiliUsage(usageFile = DEFAULT_BILI_USAGE_FILE, nowMs = Date.now()) {
  const today = todayStr(nowMs)
  const empty = { date: today, comments: 0, dynamics: 0, likes: 0, lastPostAt: 0, lastCruiseAt: 0, videoCommentedAt: {}, recent: [] }
  try {
    if (fs.existsSync(usageFile)) {
      const raw = JSON.parse(fs.readFileSync(usageFile, 'utf8'))
      if (raw && raw.date === today) {
        return {
          date: today,
          comments: Number(raw.comments || 0),
          dynamics: Number(raw.dynamics || 0),
          likes: Number(raw.likes || 0),
          lastPostAt: Number(raw.lastPostAt || 0),
          lastCruiseAt: Number(raw.lastCruiseAt || 0),
          videoCommentedAt: raw.videoCommentedAt && typeof raw.videoCommentedAt === 'object' ? raw.videoCommentedAt : {},
          recent: Array.isArray(raw.recent) ? raw.recent.slice(-20) : [],
        }
      }
      // 跨天保留 lastCruiseAt，防止午夜刚过立刻连刷
      if (raw && Number(raw.lastCruiseAt || 0) > 0) {
        empty.lastCruiseAt = Number(raw.lastCruiseAt || 0)
      }
    }
  } catch {
    /* ignore */
  }
  return empty
}

export function saveBiliUsage(usage, usageFile = DEFAULT_BILI_USAGE_FILE) {
  fs.mkdirSync(path.dirname(usageFile), { recursive: true })
  fs.writeFileSync(usageFile, JSON.stringify(usage, null, 2), 'utf8')
  return usage
}

export function resetBiliUsage(usageFile = DEFAULT_BILI_USAGE_FILE, nowMs = Date.now()) {
  const prev = readBiliUsage(usageFile, nowMs)
  return saveBiliUsage(
    { date: todayStr(nowMs), comments: 0, dynamics: 0, likes: 0, lastPostAt: 0, lastCruiseAt: prev.lastCruiseAt || 0, videoCommentedAt: {}, recent: [] },
    usageFile,
  )
}

export function readBiliCruiseLogs(logsFile = DEFAULT_BILI_LOGS_FILE, limit = 30) {
  try {
    if (fs.existsSync(logsFile)) {
      const arr = JSON.parse(fs.readFileSync(logsFile, 'utf8'))
      if (Array.isArray(arr)) return arr.slice(-limit).reverse()
    }
  } catch {
    /* ignore */
  }
  return []
}

export function appendBiliCruiseLog(entry, logsFile = DEFAULT_BILI_LOGS_FILE) {
  let prev = []
  try {
    if (fs.existsSync(logsFile)) {
      const arr = JSON.parse(fs.readFileSync(logsFile, 'utf8'))
      if (Array.isArray(arr)) prev = arr
    }
  } catch {
    prev = []
  }
  const next = prev.concat([entry]).slice(-40)
  fs.mkdirSync(path.dirname(logsFile), { recursive: true })
  fs.writeFileSync(logsFile, JSON.stringify(next, null, 2), 'utf8')
  return entry
}

export function isWithinBrowseWindows(cfg, nowMs = Date.now()) {
  if (!cfg?.browse?.timeWindowEnabled) return { allowed: true, reason: '时间窗限制未开启' }
  const wins = Array.isArray(cfg.browse.windows) ? cfg.browse.windows : []
  if (!wins.length) return { allowed: true, reason: '未设置时间窗' }
  const d = new Date(nowMs)
  const curMin = d.getHours() * 60 + d.getMinutes()
  const toMin = (s) => {
    const [h, m] = String(s || '00:00').split(':').map(Number)
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0)
  }
  for (const w of wins) {
    const s = toMin(w.start)
    const e = toMin(w.end)
    if (s <= e) {
      if (curMin >= s && curMin <= e) return { allowed: true, window: w }
    } else {
      // 跨零点窗口（如 22:00 ~ 02:00）
      if (curMin >= s || curMin <= e) return { allowed: true, window: w }
    }
  }
  const desc = wins.map((w) => `${w.start}-${w.end}`).join(' / ')
  return { allowed: false, reason: `当前时间不在允许刷 B 站时段（${desc}）内` }
}

export function parseCookiePairs(rawCookie) {
  const map = {}
  const str = String(rawCookie || '').trim()
  for (const part of str.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k && v) map[k] = v
  }
  return map
}

export function resolveBiliCookie(cfg, playerConfigFile = DEFAULT_BILI_PLAYER_CONFIG) {
  if (cfg.cookieSource === 'custom' && cfg.customCookie) {
    const pairs = parseCookiePairs(cfg.customCookie)
    return {
      source: 'custom',
      cookie: cfg.customCookie,
      sessdata: pairs.SESSDATA || '',
      csrf: pairs.bili_jct || '',
      mid: pairs.DedeUserID || '',
      profile: null,
    }
  }
  try {
    if (fs.existsSync(playerConfigFile)) {
      const pcfg = JSON.parse(fs.readFileSync(playerConfigFile, 'utf8'))
      const cookie = String(pcfg?.biliCookie || '').trim()
      const pairs = parseCookiePairs(cookie)
      return {
        source: 'bili_player',
        cookie,
        sessdata: pairs.SESSDATA || '',
        csrf: pairs.bili_jct || '',
        mid: pairs.DedeUserID || String(pcfg?.biliProfile?.mid || ''),
        profile: pcfg?.biliProfile || null,
      }
    }
  } catch {
    /* ignore */
  }
  return { source: cfg.cookieSource, cookie: '', sessdata: '', csrf: '', mid: '', profile: null }
}

let _wbiCache = { mixin: '', fetchedAt: 0 }
async function getWbiMixin(cookie, fetchImpl = fetch) {
  if (_wbiCache.mixin && Date.now() - _wbiCache.fetchedAt < 1800_000) return _wbiCache.mixin
  const res = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) },
    signal: AbortSignal.timeout(10_000),
  })
  const d = await res.json()
  const img = d?.data?.wbi_img?.img_url || ''
  const sub = d?.data?.wbi_img?.sub_url || ''
  if (!img || !sub) return ''
  const keyOf = (u) => u.slice(u.lastIndexOf('/') + 1, u.lastIndexOf('.'))
  const raw = keyOf(img) + keyOf(sub)
  const mixin = MIXIN_TAB.map((i) => raw[i] || '').join('').slice(0, 32)
  _wbiCache = { mixin, fetchedAt: Date.now() }
  return mixin
}

async function signWbiParams(params, cookie, fetchImpl = fetch) {
  const mixin = await getWbiMixin(cookie, fetchImpl)
  const wts = Math.round(Date.now() / 1000)
  const clean = (v) => String(v ?? '').replace(/[!'()*]/g, '')
  const all = { ...params, wts }
  const qs = Object.keys(all)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean(all[k]))}`)
    .join('&')
  if (!mixin) return qs
  const wRid = crypto.createHash('md5').update(qs + mixin).digest('hex')
  return `${qs}&w_rid=${wRid}`
}

export async function checkBiliAccountStatus({
  configFile = DEFAULT_BILI_CONFIG_FILE,
  usageFile = DEFAULT_BILI_USAGE_FILE,
  playerConfigFile = DEFAULT_BILI_PLAYER_CONFIG,
  fetchImpl = fetch,
} = {}) {
  const cfg = readBiliSocialConfig(configFile)
  const usage = readBiliUsage(usageFile)
  const auth = resolveBiliCookie(cfg, playerConfigFile)
  const windowState = isWithinBrowseWindows(cfg)

  if (!auth.cookie || !auth.sessdata) {
    return {
      ok: true,
      loggedIn: false,
      source: auth.source,
      account: null,
      windowState,
      usage,
      error: '未检测到 B 站 Cookie，请先在「视频」插件扫码登录 B 站，或在下方填入独立 Cookie',
    }
  }
  try {
    const res = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: auth.cookie },
      signal: AbortSignal.timeout(10_000),
    })
    const d = await res.json()
    if (d && d.code === 0 && d.data && d.data.isLogin) {
      return {
        ok: true,
        loggedIn: true,
        source: auth.source,
        account: {
          mid: d.data.mid,
          uname: d.data.uname,
          level: d.data.level_info?.current_level ?? null,
          coins: d.data.money ?? null,
          vip: Boolean(d.data.vipStatus),
        },
        windowState,
        usage,
      }
    }
    return {
      ok: true,
      loggedIn: false,
      source: auth.source,
      account: auth.profile,
      windowState,
      usage,
      error: `登录态已失效（code=${d?.code} ${d?.message || ''}）`,
    }
  } catch (err) {
    return {
      ok: false,
      loggedIn: false,
      source: auth.source,
      account: auth.profile,
      windowState,
      usage,
      error: String((err && err.message) || err),
    }
  }
}

async function resolveVideoAid(bvidOrAid, cookie, fetchImpl = fetch) {
  const raw = String(bvidOrAid || '').trim()
  if (/^\d+$/.test(raw)) return { aid: Number(raw), bvid: '', title: '' }
  const bvidMatch = raw.match(/BV[0-9A-Za-z]{10}/)
  const bvid = bvidMatch ? bvidMatch[0] : raw
  const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...(cookie ? { Cookie: cookie } : {}) },
    signal: AbortSignal.timeout(10_000),
  })
  const d = await res.json()
  if (d && d.code === 0 && d.data && d.data.aid) {
    return { aid: Number(d.data.aid), bvid: d.data.bvid || bvid, title: d.data.title || '', owner: d.data.owner?.name || '' }
  }
  throw new Error(d?.message || `无法解析视频 ${bvid}`)
}

export async function fetchBiliFeed({
  mode = '',
  limit = 0,
  keyword = '',
  configFile = DEFAULT_BILI_CONFIG_FILE,
  playerConfigFile = DEFAULT_BILI_PLAYER_CONFIG,
  fetchImpl = fetch,
} = {}) {
  const cfg = readBiliSocialConfig(configFile)
  const auth = resolveBiliCookie(cfg, playerConfigFile)
  const chosenMode = mode === 'following' || mode === 'popular' || mode === 'rcmd' ? mode : cfg.browse.defaultMode
  const maxItems = Math.round(clampNum(limit || cfg.browse.maxVideosPerRun, 1, 20, cfg.browse.maxVideosPerRun))
  const headers = {
    'User-Agent': UA,
    Referer: 'https://www.bilibili.com/',
    ...(auth.cookie ? { Cookie: auth.cookie } : {}),
  }

  let items = []
  if (chosenMode === 'following') {
    if (!auth.cookie) return { ok: false, error: '查看关注动态需要先登录 B 站' }
    const res = await fetchImpl('https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/all?type=all&page=1', {
      headers: { ...headers, Referer: 'https://t.bilibili.com/' },
      signal: AbortSignal.timeout(12_000),
    })
    const d = await res.json()
    if (!d || d.code !== 0) return { ok: false, error: `关注动态拉取失败：${d?.message || d?.code}` }
    for (const it of d.data?.items || []) {
      const author = it?.modules?.module_author?.name || ''
      const major = it?.modules?.module_dynamic?.major || {}
      const descText = it?.modules?.module_dynamic?.desc?.text || ''
      const arc = major.archive || null
      items.push({
        kind: arc ? 'video' : 'dynamic',
        id: arc ? arc.bvid : it.id_str,
        bvid: arc ? arc.bvid : '',
        title: arc ? arc.title : descText.slice(0, 80),
        author,
        desc: arc ? (arc.desc || descText) : descText,
        url: arc ? `https://www.bilibili.com/video/${arc.bvid}` : `https://t.bilibili.com/${it.id_str}`,
        stat: arc ? `${arc.stat?.play || ''}播放 · ${arc.stat?.danmaku || ''}弹幕` : '',
      })
    }
  } else if (chosenMode === 'popular') {
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/popular?ps=${Math.min(20, maxItems * 2)}&pn=1`, {
      headers,
      signal: AbortSignal.timeout(12_000),
    })
    const d = await res.json()
    if (!d || d.code !== 0) return { ok: false, error: `热门榜拉取失败：${d?.message || d?.code}` }
    for (const v of d.data?.list || []) {
      items.push({
        kind: 'video',
        id: v.bvid,
        bvid: v.bvid,
        aid: v.aid,
        title: v.title || '',
        author: v.owner?.name || '',
        desc: (v.desc || '').slice(0, 120),
        url: `https://www.bilibili.com/video/${v.bvid}`,
        stat: `${v.stat?.view || 0}播放 · ${v.stat?.like || 0}赞`,
      })
    }
  } else {
    // 首页推荐流（带 WBI 签名）
    const qs = await signWbiParams({ ps: Math.min(20, maxItems * 2), fresh_type: 4 }, auth.cookie, fetchImpl)
    const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd?${qs}`, {
      headers,
      signal: AbortSignal.timeout(12_000),
    })
    const d = await res.json()
    if (!d || d.code !== 0) return { ok: false, error: `推荐流拉取失败：${d?.message || d?.code}` }
    for (const v of d.data?.item || []) {
      if (!v || !v.bvid) continue
      items.push({
        kind: 'video',
        id: v.bvid,
        bvid: v.bvid,
        aid: v.id,
        title: v.title || '',
        author: v.owner?.name || '',
        desc: '',
        url: `https://www.bilibili.com/video/${v.bvid}`,
        stat: `${v.stat?.view || 0}播放 · ${v.stat?.like || 0}赞`,
      })
    }
  }

  // 按大屏偏好过滤屏蔽词、按喜欢主题加权排序
  const dislikes = (cfg.preferences.dislikeKeywords || []).map((k) => k.toLowerCase())
  const likes = (cfg.preferences.likeTopics || []).map((k) => k.toLowerCase())
  const kwLow = String(keyword || '').trim().toLowerCase()

  const filtered = items
    .filter((it) => {
      const hay = `${it.title} ${it.author} ${it.desc}`.toLowerCase()
      if (dislikes.some((bad) => bad && hay.includes(bad))) return false
      if (kwLow && !hay.includes(kwLow)) return false
      return true
    })
    .map((it) => {
      const hay = `${it.title} ${it.author} ${it.desc}`.toLowerCase()
      const hitLikes = likes.filter((lk) => lk && hay.includes(lk))
      return { ...it, _score: hitLikes.length, matchedTopics: hitLikes }
    })
    .sort((a, b) => b._score - a._score)
    .slice(0, maxItems)
    .map(({ _score, ...rest }) => rest)

  return {
    ok: true,
    mode: chosenMode,
    count: filtered.length,
    windowState: isWithinBrowseWindows(cfg),
    items: filtered,
  }
}

function checkWriteGate(cfg, usage, kind, targetKey = '', nowMs = Date.now()) {
  if (!cfg.enabled) return { ok: false, error: 'B 站互动功能已在大屏「B站设置」中关闭' }
  if (kind === 'comment' && !cfg.interact.allowComment) return { ok: false, error: '大屏「B站设置」未开启允许发评论' }
  if (kind === 'dynamic' && !cfg.interact.allowDynamic) return { ok: false, error: '大屏「B站设置」未开启允许发动态' }
  if (kind === 'like' && !cfg.interact.allowLikeCoinFav) return { ok: false, error: '大屏「B站设置」未开启允许点赞/投币/收藏' }

  const win = isWithinBrowseWindows(cfg, nowMs)
  if (!win.allowed) return { ok: false, error: win.reason }

  if (kind === 'comment' && cfg.limits.dailyCommentLimit > 0 && usage.comments >= cfg.limits.dailyCommentLimit) {
    return { ok: false, error: `今日评论已达上限（${usage.comments}/${cfg.limits.dailyCommentLimit}）` }
  }
  if (kind === 'dynamic' && cfg.limits.dailyDynamicLimit > 0 && usage.dynamics >= cfg.limits.dailyDynamicLimit) {
    return { ok: false, error: `今日动态已达上限（${usage.dynamics}/${cfg.limits.dailyDynamicLimit}）` }
  }
  if (kind === 'like' && cfg.limits.dailyLikeLimit > 0 && usage.likes >= cfg.limits.dailyLikeLimit) {
    return { ok: false, error: `今日点赞已达上限（${usage.likes}/${cfg.limits.dailyLikeLimit}）` }
  }

  if ((kind === 'comment' || kind === 'dynamic') && cfg.limits.minGapMinutes > 0 && usage.lastPostAt > 0) {
    const waitMs = cfg.limits.minGapMinutes * 60_000 - (nowMs - usage.lastPostAt)
    if (waitMs > 0) {
      return { ok: false, error: `防风控发言间隔冷却中，请约 ${Math.ceil(waitMs / 60_000)} 分钟后再发` }
    }
  }
  if (kind === 'comment' && targetKey && cfg.limits.perVideoCooldownMinutes > 0) {
    const lastV = Number(usage.videoCommentedAt?.[targetKey] || 0)
    const waitMs = cfg.limits.perVideoCooldownMinutes * 60_000 - (nowMs - lastV)
    if (lastV > 0 && waitMs > 0) {
      return { ok: false, error: `同视频防重复评论冷却中（还需约 ${Math.ceil(waitMs / 60_000)} 分钟）` }
    }
  }
  return { ok: true }
}

export function buildJarvisBiliSocialTools({
  configFile = DEFAULT_BILI_CONFIG_FILE,
  usageFile = DEFAULT_BILI_USAGE_FILE,
  playerConfigFile = DEFAULT_BILI_PLAYER_CONFIG,
  fetchImpl = fetch,
} = {}) {
  const biliFeed = {
    name: 'bili_feed',
    description:
      '刷 B 站：拉取首页推荐流（rcmd）、热门榜（popular）或关注 UP 主动态流（following），自动应用大屏「B站设置」里的喜欢主题加权与屏蔽词过滤。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['rcmd', 'following', 'popular'], description: '留空使用大屏默认模式' },
        limit: { type: 'integer', description: '返回条数（1-20，默认取大屏单次浏览上限）' },
        keyword: { type: 'string', description: '可选：按关键词再筛选结果' },
      },
    },
    async execute(args) {
      const cfg = readBiliSocialConfig(configFile)
      if (!cfg.enabled) return { ok: false, error: 'B 站互动功能已在大屏「B站设置」中关闭' }
      return fetchBiliFeed({
        mode: args?.mode || '',
        limit: args?.limit || 0,
        keyword: args?.keyword || '',
        configFile,
        playerConfigFile,
        fetchImpl,
      })
    },
  }

  const biliComments = {
    name: 'bili_comments',
    description: '读取指定 B 站视频（BV 号或 AV 号）的热门评论与楼中楼回复，用于总结评论区风向或准备回复。',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '视频 BV 号（如 BV1xx411c7mD）或 AV 号' },
        limit: { type: 'integer', description: '返回热评条数（1-20，默认 10）' },
      },
      required: ['bvid'],
    },
    async execute(args) {
      const cfg = readBiliSocialConfig(configFile)
      const auth = resolveBiliCookie(cfg, playerConfigFile)
      const limit = Math.round(clampNum(args?.limit, 1, 20, 10))
      const info = await resolveVideoAid(args?.bvid, auth.cookie, fetchImpl)
      const res = await fetchImpl(
        `https://api.bilibili.com/x/v2/reply?type=1&oid=${info.aid}&sort=2&ps=${limit}&pn=1`,
        {
          headers: { 'User-Agent': UA, Referer: `https://www.bilibili.com/video/${info.bvid || ''}`, ...(auth.cookie ? { Cookie: auth.cookie } : {}) },
          signal: AbortSignal.timeout(12_000),
        },
      )
      const d = await res.json()
      if (!d || d.code !== 0) return { ok: false, error: `评论拉取失败：${d?.message || d?.code}` }
      const replies = (d.data?.replies || []).slice(0, limit).map((r) => ({
        rpid: r.rpid_str || String(r.rpid),
        author: r.member?.uname || '',
        likes: r.like || 0,
        message: String(r.content?.message || '').slice(0, 260),
        subReplies: (r.replies || []).slice(0, 3).map((sr) => ({
          rpid: sr.rpid_str || String(sr.rpid),
          author: sr.member?.uname || '',
          message: String(sr.content?.message || '').slice(0, 160),
        })),
      }))
      return { ok: true, bvid: info.bvid, aid: info.aid, title: info.title, total: d.data?.page?.count || replies.length, replies }
    },
  }

  const biliPostComment = {
    name: 'bili_post_comment',
    description:
      '给指定 B 站视频发表评论或回复楼中楼。自动遵守大屏「B站设置」的时间窗、每日上限、发言间隔与同视频防重复冷却护栏，通过后直接发出。',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '目标视频 BV 号或 AV 号' },
        message: { type: 'string', description: '评论正文内容' },
        root: { type: 'string', description: '可选：回复某条一级评论时的根评论 rpid' },
        parent: { type: 'string', description: '可选：回复具体楼中楼评论时的父评论 rpid' },
      },
      required: ['bvid', 'message'],
    },
    async execute(args) {
      const cfg = readBiliSocialConfig(configFile)
      const usage = readBiliUsage(usageFile)
      const auth = resolveBiliCookie(cfg, playerConfigFile)
      const message = String(args?.message || '').trim()
      if (!message) return { ok: false, error: '评论正文不能为空' }
      if (message.length > cfg.interact.commentMaxLen) {
        return { ok: false, error: `评论超过大屏设置字数上限（${message.length}/${cfg.interact.commentMaxLen}）` }
      }
      const info = await resolveVideoAid(args?.bvid, auth.cookie, fetchImpl)
      const targetKey = info.bvid || String(info.aid)
      const gate = checkWriteGate(cfg, usage, 'comment', targetKey)
      if (!gate.ok) return gate

      if (!auth.sessdata || !auth.csrf) return { ok: false, error: '缺少有效 B 站 Cookie（SESSDATA / bili_jct），请先登录 B 站' }
      const form = new URLSearchParams({
        type: '1',
        oid: String(info.aid),
        message,
        plat: '1',
        csrf: auth.csrf,
      })
      if (args?.root) form.set('root', String(args.root))
      if (args?.parent) form.set('parent', String(args.parent))
      const res = await fetchImpl('https://api.bilibili.com/x/v2/reply/add', {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: `https://www.bilibili.com/video/${info.bvid || ''}`,
          Origin: 'https://www.bilibili.com',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: auth.cookie,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      })
      const out = await res.json()
      if (!out || out.code !== 0) {
        return { ok: false, code: out?.code, error: `评论发送失败：${out?.message || out?.code}` }
      }
      const nowMs = Date.now()
      usage.comments += 1
      usage.lastPostAt = nowMs
      usage.videoCommentedAt[targetKey] = nowMs
      usage.recent.push({ kind: 'comment', target: targetKey, text: message.slice(0, 60), at: nowMs })
      saveBiliUsage(usage, usageFile)
      return {
        ok: true,
        rpid: out.data?.rpid_str || String(out.data?.rpid || ''),
        bvid: info.bvid,
        title: info.title,
        todayComments: `${usage.comments}/${cfg.limits.dailyCommentLimit || '∞'}`,
      }
    },
  }

  const biliPostDynamic = {
    name: 'bili_post_dynamic',
    description:
      '在 B 站发布一条文字动态（自动附带大屏设置的动态前缀，遵守时间窗/日上限/间隔防风控闸门，通过后直接发出）。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '动态正文内容' },
      },
      required: ['text'],
    },
    async execute(args) {
      const cfg = readBiliSocialConfig(configFile)
      const usage = readBiliUsage(usageFile)
      const auth = resolveBiliCookie(cfg, playerConfigFile)
      const rawText = String(args?.text || '').trim()
      if (!rawText) return { ok: false, error: '动态内容不能为空' }
      const prefix = cfg.interact.dynamicPrefix ? `${cfg.interact.dynamicPrefix} ` : ''
      const finalText = prefix && !rawText.startsWith(cfg.interact.dynamicPrefix) ? `${prefix}${rawText}` : rawText
      const gate = checkWriteGate(cfg, usage, 'dynamic', 'dynamic')
      if (!gate.ok) return gate

      if (!auth.sessdata || !auth.csrf) return { ok: false, error: '缺少有效 B 站 Cookie（SESSDATA / bili_jct），请先登录 B 站' }
      const qs = await signWbiParams({ csrf: auth.csrf }, auth.cookie, fetchImpl)
      const payload = {
        dyn_req: {
          content: { contents: [{ raw_text: finalText, type: 1, biz_id: '' }] },
          scene: 1,
          meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
        },
      }
      const res = await fetchImpl(`https://api.bilibili.com/x/dynamic/feed/create/dyn?${qs}`, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: 'https://t.bilibili.com/',
          Origin: 'https://t.bilibili.com',
          'Content-Type': 'application/json',
          Cookie: auth.cookie,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12_000),
      })
      const out = await res.json()
      if (!out || out.code !== 0) {
        return { ok: false, code: out?.code, error: `动态发布失败：${out?.message || out?.code}` }
      }
      const nowMs = Date.now()
      usage.dynamics += 1
      usage.lastPostAt = nowMs
      usage.recent.push({ kind: 'dynamic', target: 'dynamic', text: finalText.slice(0, 60), at: nowMs })
      saveBiliUsage(usage, usageFile)
      return {
        ok: true,
        dynId: out.data?.dyn_id_str || '',
        text: finalText,
        todayDynamics: `${usage.dynamics}/${cfg.limits.dailyDynamicLimit || '∞'}`,
      }
    },
  }

  const biliInteract = {
    name: 'bili_interact',
    description: '对指定 B 站视频执行点赞（like）或投币（coin），遵守大屏「B站设置」的互动开关与每日限额。',
    parameters: {
      type: 'object',
      properties: {
        bvid: { type: 'string', description: '目标视频 BV 号或 AV 号' },
        action: { type: 'string', enum: ['like', 'coin'], description: 'like（点赞）或 coin（投 1 枚币）' },
      },
      required: ['bvid', 'action'],
    },
    async execute(args) {
      const cfg = readBiliSocialConfig(configFile)
      const usage = readBiliUsage(usageFile)
      const auth = resolveBiliCookie(cfg, playerConfigFile)
      const gate = checkWriteGate(cfg, usage, 'like')
      if (!gate.ok) return gate
      if (!auth.sessdata || !auth.csrf) return { ok: false, error: '缺少有效 B 站 Cookie，请先登录 B 站' }

      const info = await resolveVideoAid(args?.bvid, auth.cookie, fetchImpl)
      const action = args?.action === 'coin' ? 'coin' : 'like'
      const endpoint = action === 'coin'
        ? 'https://api.bilibili.com/x/web-interface/coin/add'
        : 'https://api.bilibili.com/x/web-interface/archive/like'
      const form = action === 'coin'
        ? new URLSearchParams({ aid: String(info.aid), multiply: '1', select_like: '1', csrf: auth.csrf })
        : new URLSearchParams({ aid: String(info.aid), like: '1', csrf: auth.csrf })

      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: `https://www.bilibili.com/video/${info.bvid || ''}`,
          Origin: 'https://www.bilibili.com',
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: auth.cookie,
        },
        body: form.toString(),
        signal: AbortSignal.timeout(12_000),
      })
      const out = await res.json()
      if (!out || out.code !== 0) return { ok: false, code: out?.code, error: `操作失败：${out?.message || out?.code}` }
      usage.likes += 1
      usage.recent.push({ kind: action, target: info.bvid || String(info.aid), text: info.title.slice(0, 50), at: Date.now() })
      saveBiliUsage(usage, usageFile)
      return { ok: true, action, bvid: info.bvid, title: info.title, todayLikes: `${usage.likes}/${cfg.limits.dailyLikeLimit || '∞'}` }
    },
  }

  return [biliFeed, biliComments, biliPostComment, biliPostDynamic, biliInteract]
}

let _cruiseInFlight = false

function extractJsonObject(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const cand = fenced ? fenced[1].trim() : s
  const start = cand.indexOf('{')
  const end = cand.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(cand.slice(start, end + 1))
  } catch {
    return null
  }
}

async function askLlmForCruisePlan({ db, ctx, resolveRoute, cfg, videos, commentsByBvid }) {
  const llm = ctx && (typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm)
  if (!llm || typeof llm.prepareCall !== 'function') return { plan: null, modelUsed: '' }
  const customOverride = (cfg?.model?.provider && cfg?.model?.model)
    ? { provider: cfg.model.provider, model: cfg.model.model, effort: cfg.model.effort || '' }
    : null
  const route = typeof resolveRoute === 'function' ? resolveRoute(db, ctx, customOverride) : customOverride
  if (!route || !route.provider || !route.model) return { plan: null, modelUsed: '' }
  const modelUsed = `${route.provider}/${route.model}${route.effort ? ` (${route.effort})` : ''}`

  const personaSvc = globalThis[PILOT_PERSONA_BRIDGE_KEY]
  let persona = null
  try {
    if (personaSvc && typeof personaSvc.getActivePersona === 'function') persona = personaSvc.getActivePersona()
  } catch { /* ignore */ }

  const videoLines = videos.map((v, i) => {
    const cmts = commentsByBvid[v.bvid] || []
    const cmtStr = cmts.length ? ` | 热评：${cmts.slice(0, 2).map((c) => c.message.slice(0, 50)).join(' / ')}` : ''
    return `${i + 1}. [${v.bvid || v.id}] ${v.title}（UP：${v.author}，${v.stat || ''}）${v.matchedTopics?.length ? ` [命中偏好:${v.matchedTopics.join(',')}]` : ''}${cmtStr}`
  }).join('\n')

  const personaHint = persona
    ? `你是「${persona.displayName || 'AI 娘'}」，身份：${persona.identity || '智能助手'}，说话风格：${persona.style || '自然亲切'}。`
    : '你是一位自然、克制、有品位的 B 站冲浪助手。'

  const prompt = [
    personaHint,
    '你刚刷完一轮 B 站视频列表，请严格输出一个纯 JSON 对象（不要输出其他文字）：',
    '{',
    '  "summary": "用 2-3 句简明总结本轮刷到的亮点内容（给主人看）",',
    `  "likeBvid": ${cfg.interact.allowLikeCoinFav ? '"挑 1 个最值得点赞的 BV 号，没有则留空字符串"' : '""'},`,
    `  "comment": ${cfg.interact.allowComment ? '{ "bvid": "挑 1 个最有共鸣的 BV 号，不想评则留空", "message": "自然真诚、像普通观众的短评（不超过 ' + cfg.interact.commentMaxLen + ' 字，不带机器人味、不暴露AI身份）" }' : 'null'},`,
    `  "dynamicText": ${cfg.interact.allowDynamic ? '"可选：结合本轮有趣发现发 1 条轻松自然的个人动态（40-120 字，不想发则留空字符串）"' : '""'}`,
    '}',
    '',
    '本轮刷到的 B 站内容：',
    videoLines,
  ].join('\n')

  const invoke = async (useEffort) => {
    const call = await llm.prepareCall({ provider: route.provider, model: route.model })
    const req = {
      system: '你只输出合法 JSON，不输出 Markdown 之外的解释文字。',
      messages: [{ id: `bili-cruise-${Date.now()}`, role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 700,
      ...(useEffort ? { reasoningEffort: useEffort } : {}),
    }
    let out = ''
    for await (const ev of call.stream(req)) {
      if (ev && ev.type === 'text-delta' && typeof ev.text === 'string') out += ev.text
    }
    return out
  }

  let out = ''
  try {
    out = await invoke(route.effort || '')
  } catch (err) {
    if (route.effort) out = await invoke('')
    else throw err
  }
  return { plan: extractJsonObject(out), modelUsed }
}

function appendDigestToObsidian(summary, videos, actions, obsidianVaultPath = '') {
  try {
    const vault = resolveObsidianVaultPath(obsidianVaultPath)
    if (!vault || !fs.existsSync(vault)) return ''
    const now = new Date()
    const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const stamp = `${ym}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    const dir = path.join(vault, 'B站巡航笔记')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${ym}.md`)
    const lines = [
      `\n## ${stamp} B站巡航`,
      summary ? `> ${summary}` : '',
      ...videos.slice(0, 6).map((v) => `- [${v.title}](${v.url}) · ${v.author}`),
      actions.length ? `- 互动记录：${actions.map((a) => `${a.label}(${a.ok ? '成功' : a.error || '跳过'})`).join('；')}` : '',
      '',
    ].filter((x) => x !== undefined).join('\n')
    fs.appendFileSync(file, lines, 'utf8')
    return `B站巡航笔记/${ym}.md`
  } catch {
    return ''
  }
}

export async function runBiliCruiseOnce({
  db = null,
  ctx = null,
  resolveRoute = null,
  manual = false,
  configFile = DEFAULT_BILI_CONFIG_FILE,
  usageFile = DEFAULT_BILI_USAGE_FILE,
  logsFile = DEFAULT_BILI_LOGS_FILE,
  playerConfigFile = DEFAULT_BILI_PLAYER_CONFIG,
  obsidianVaultPath = '',
  fetchImpl = fetch,
} = {}) {
  if (_cruiseInFlight) {
    return { ok: false, busy: true, error: '当前已有一轮 B 站巡航正在执行中，请稍候' }
  }
  const startedAt = Date.now()
  const cfg = readBiliSocialConfig(configFile)
  const usage = readBiliUsage(usageFile, startedAt)
  const trigger = manual ? 'manual' : 'auto'

  if (!cfg.enabled) {
    return { ok: false, error: 'B 站功能已在大屏「B站设置」中关闭' }
  }
  if (!manual) {
    if (!cfg.browse.autoBrowseEnabled) return { ok: true, skipped: true, reason: '自动巡航未开启' }
    const win = isWithinBrowseWindows(cfg, startedAt)
    if (!win.allowed) return { ok: true, skipped: true, reason: win.reason }
    const gapMs = cfg.browse.autoIntervalMin * 60_000
    if (usage.lastCruiseAt > 0 && startedAt - usage.lastCruiseAt < gapMs) {
      return { ok: true, skipped: true, reason: '未到下次巡航间隔' }
    }
    if (cfg.browse.skipChance > 0 && Math.random() < cfg.browse.skipChance) {
      usage.lastCruiseAt = startedAt
      saveBiliUsage(usage, usageFile)
      const entry = appendBiliCruiseLog({
        id: `cruise-${startedAt}`,
        at: startedAt,
        trigger,
        status: 'skipped',
        summary: `按拟人随机跳过概率（${Math.round(cfg.browse.skipChance * 100)}%）本轮休息一次`,
        videos: [],
        actions: [],
        durationMs: Date.now() - startedAt,
      }, logsFile)
      return { ok: true, skipped: true, log: entry }
    }
  }

  _cruiseInFlight = true
  try {
    const [feedTool, commentsTool, postCommentTool, postDynamicTool, interactTool] = buildJarvisBiliSocialTools({
      configFile,
      usageFile,
      playerConfigFile,
      fetchImpl,
    })

    const feed = await feedTool.execute({ mode: cfg.browse.defaultMode, limit: cfg.browse.maxVideosPerRun })
    if (!feed || !feed.ok || !Array.isArray(feed.items) || !feed.items.length) {
      const errMsg = (feed && feed.error) || '未拉取到符合偏好的 B 站视频'
      const entry = appendBiliCruiseLog({
        id: `cruise-${startedAt}`,
        at: startedAt,
        trigger,
        status: 'error',
        summary: errMsg,
        videos: [],
        actions: [],
        durationMs: Date.now() - startedAt,
      }, logsFile)
      return { ok: false, error: errMsg, log: entry }
    }

    const videos = feed.items
    const commentsByBvid = {}
    for (const v of videos.slice(0, 2)) {
      if (!v.bvid) continue
      try {
        const cm = await commentsTool.execute({ bvid: v.bvid, limit: 5 })
        if (cm && cm.ok && Array.isArray(cm.replies)) commentsByBvid[v.bvid] = cm.replies
      } catch { /* ignore */ }
    }

    let plan = null
    let modelUsed = ''
    try {
      const llmRes = await askLlmForCruisePlan({ db, ctx, resolveRoute, cfg, videos, commentsByBvid })
      plan = llmRes ? llmRes.plan : null
      modelUsed = (llmRes && llmRes.modelUsed) || ''
    } catch {
      plan = null
    }

    const summary = String((plan && plan.summary) || `本轮共浏览 ${videos.length} 条 B 站内容（${videos.slice(0, 2).map((v) => v.title).join('；')}）`).trim()
    const actions = []

    if (plan && plan.likeBvid && cfg.interact.allowLikeCoinFav) {
      const r = await interactTool.execute({ bvid: String(plan.likeBvid).trim(), action: 'like' })
      actions.push({ kind: 'like', target: String(plan.likeBvid).trim(), label: `点赞 ${plan.likeBvid}`, ok: Boolean(r && r.ok), error: r && !r.ok ? r.error : '' })
    }
    if (plan && plan.comment && plan.comment.bvid && plan.comment.message && cfg.interact.allowComment) {
      const bvid = String(plan.comment.bvid).trim()
      const msg = String(plan.comment.message).trim().slice(0, cfg.interact.commentMaxLen)
      const r = await postCommentTool.execute({ bvid, message: msg })
      actions.push({ kind: 'comment', target: bvid, text: msg, label: `评论 ${bvid}`, ok: Boolean(r && r.ok), error: r && !r.ok ? r.error : '' })
    }
    if (plan && plan.dynamicText && String(plan.dynamicText).trim() && cfg.interact.allowDynamic) {
      const txt = String(plan.dynamicText).trim()
      const r = await postDynamicTool.execute({ text: txt })
      actions.push({ kind: 'dynamic', target: 'dynamic', text: txt, label: '发布动态', ok: Boolean(r && r.ok), error: r && !r.ok ? r.error : '' })
    }

    let obsidianNote = ''
    if (cfg.browse.saveDigestToObsidian) {
      obsidianNote = appendDigestToObsidian(summary, videos, actions, obsidianVaultPath)
    }

    const latestUsage = readBiliUsage(usageFile, Date.now())
    latestUsage.lastCruiseAt = Date.now()
    saveBiliUsage(latestUsage, usageFile)

    const logEntry = appendBiliCruiseLog({
      id: `cruise-${startedAt}`,
      at: startedAt,
      trigger,
      status: 'ok',
      mode: feed.mode,
      modelUsed,
      summary,
      videos: videos.map((v) => ({ bvid: v.bvid || v.id, title: v.title, author: v.author })),
      actions,
      obsidianNote,
      durationMs: Date.now() - startedAt,
    }, logsFile)

    return { ok: true, log: logEntry, usage: latestUsage }
  } catch (err) {
    const errMsg = String((err && err.message) || err)
    const entry = appendBiliCruiseLog({
      id: `cruise-${startedAt}`,
      at: startedAt,
      trigger,
      status: 'error',
      summary: `巡航异常：${errMsg}`,
      videos: [],
      actions: [],
      durationMs: Date.now() - startedAt,
    }, logsFile)
    return { ok: false, error: errMsg, log: entry }
  } finally {
    _cruiseInFlight = false
  }
}

export async function maybeRunScheduledBiliCruise({ db, ctx, resolveRoute, logger } = {}) {
  try {
    const res = await runBiliCruiseOnce({ db, ctx, resolveRoute, manual: false })
    if (res && !res.skipped && res.log) {
      logger?.info?.(`[dsh-super-hub] B站定时巡航完成: status=${res.log.status} videos=${res.log.videos?.length || 0} actions=${res.log.actions?.length || 0}`)
    }
    return res
  } catch (err) {
    logger?.warn?.(`[dsh-super-hub] B站定时巡航异常: ${String((err && err.message) || err)}`)
    return { ok: false, error: String((err && err.message) || err) }
  }
}
