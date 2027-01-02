import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const MUSIC_DEDUP_WINDOW_MS = 90_000
const TAKEOUT_DEDUP_WINDOW_MS = 10 * 60_000

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

export function getLifeHistoryDbPath(customPath = '') {
  if (customPath) return customPath
  return path.join(getDshHome(), 'agent-cockpit', 'life-history.sqlite')
}

export function getDefaultMusicStatePath(customPath = '') {
  if (customPath) return customPath
  const musicDir = process.env.DSH_MUSIC_DATA || path.join(getDshHome(), 'dsh-music')
  return path.join(musicDir, 'state.json')
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

function formatDateTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function roundMoney(v) {
  if (v === undefined || v === null || v === '') return null
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n * 100) / 100
}

function normalizeArtists(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean).join(' / ').slice(0, 160)
  }
  return String(raw || '').trim().slice(0, 160)
}

function normalizeItems(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x || '').trim()).filter(Boolean).join('、').slice(0, 400)
  }
  return String(raw || '').trim().slice(0, 400)
}

function buildMusicDedupKey(uid, title, artists) {
  const cleanUid = String(uid || '').trim().toLowerCase()
  if (cleanUid) return `uid:${cleanUid}`
  return `ta:${String(title || '').trim().toLowerCase()}|${String(artists || '').trim().toLowerCase()}`
}

export function openLifeHistoryDb(customDbPath = '') {
  const dbFile = customDbPath === ':memory:' ? ':memory:' : getLifeHistoryDbPath(customDbPath)
  if (dbFile !== ':memory:') {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
  }
  const db = new DatabaseSync(dbFile)
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS music_plays (
      id TEXT PRIMARY KEY,
      played_at INTEGER NOT NULL,
      uid TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      artists TEXT NOT NULL DEFAULT '',
      album TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      playlist TEXT NOT NULL DEFAULT '',
      trigger TEXT NOT NULL DEFAULT 'jarvis',
      dedup_key TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_music_plays_at ON music_plays(played_at DESC);
    CREATE INDEX IF NOT EXISTS idx_music_plays_dedup ON music_plays(dedup_key, played_at DESC);

    CREATE TABLE IF NOT EXISTS takeout_orders (
      id TEXT PRIMARY KEY,
      ordered_at INTEGER NOT NULL,
      platform TEXT NOT NULL DEFAULT '淘宝闪购',
      shop TEXT NOT NULL,
      items TEXT NOT NULL DEFAULT '',
      price REAL,
      notes TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'checkout',
      source TEXT NOT NULL DEFAULT 'jarvis'
    );
    CREATE INDEX IF NOT EXISTS idx_takeout_orders_at ON takeout_orders(ordered_at DESC);
    CREATE INDEX IF NOT EXISTS idx_takeout_orders_shop ON takeout_orders(shop);

    CREATE TABLE IF NOT EXISTS life_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `)
  return db
}

/* ======================== 1. 播歌历史 ======================== */

export function recordMusicPlay(db, input = {}) {
  const title = String(input.title || input.name || '').trim().slice(0, 160)
  if (!title) return { ok: false, error: '缺少歌曲名称 title' }

  const uid = String(input.uid || '').trim().slice(0, 120)
  const artists = normalizeArtists(input.artists || input.artist)
  const album = String(input.album || '').trim().slice(0, 160)
  const source = String(input.source || '').trim().toLowerCase().slice(0, 32)
  const playlist = String(input.playlist || '').trim().slice(0, 120)
  const trigger = String(input.trigger || 'jarvis').trim().slice(0, 32) || 'jarvis'
  const playedAt = Number.isFinite(Number(input.playedAt)) && Number(input.playedAt) > 0
    ? Math.floor(Number(input.playedAt))
    : Date.now()
  const dedupKey = buildMusicDedupKey(uid, title, artists)
  const dedupWindowMs = Number.isFinite(Number(input.dedupWindowMs))
    ? Math.max(0, Number(input.dedupWindowMs))
    : MUSIC_DEDUP_WINDOW_MS

  if (dedupWindowMs > 0) {
    const existing = db.prepare(
      'SELECT id, played_at FROM music_plays WHERE dedup_key = ? AND ABS(played_at - ?) <= ? ORDER BY played_at DESC LIMIT 1'
    ).get(dedupKey, playedAt, dedupWindowMs)
    if (existing) {
      return {
        ok: true,
        deduped: true,
        id: existing.id,
        playedAt: existing.played_at,
        title,
        artists
      }
    }
  }

  const id = `mp_${randomUUID().slice(0, 12)}`
  db.prepare(`
    INSERT INTO music_plays (id, played_at, uid, title, artists, album, source, playlist, trigger, dedup_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, playedAt, uid, title, artists, album, source, playlist, trigger, dedupKey)

  return {
    ok: true,
    deduped: false,
    id,
    playedAt,
    playedAtText: formatDateTime(playedAt),
    uid,
    title,
    artists,
    album,
    source,
    playlist,
    trigger
  }
}

/**
 * 从 dsh_music 工具的参数与返回值中提取本次播放的曲目信息（用于无感自动落盘）。
 */
export function extractMusicPlayFromToolOutcome(args = {}, rawValue = null) {
  if (!rawValue || typeof rawValue !== 'object' || rawValue.ok === false || rawValue.isError === true) {
    return null
  }
  const action = String(args?.action || '').trim().toLowerCase()
  const track = rawValue.track && typeof rawValue.track === 'object' ? rawValue.track : null
  if (!track || !String(track.name || track.title || '').trim()) return null

  // 仅在明确触发播放，或 status 确认正在播放时记录
  if (action === 'play' || action === 'next' || action === 'prev') {
    return {
      uid: String(track.uid || '').trim(),
      title: String(track.name || track.title || '').trim(),
      artists: normalizeArtists(track.artists || track.artist),
      album: String(track.album || '').trim(),
      source: String(track.source || args?.source || '').trim().toLowerCase(),
      playlist: String(rawValue.playlist || args?.playlist || '').trim(),
      trigger: `dsh_music:${action}`
    }
  }
  if ((action === 'status' || action === 'now_playing' || action === 'now') && rawValue.playing === true) {
    return {
      uid: String(track.uid || '').trim(),
      title: String(track.name || track.title || '').trim(),
      artists: normalizeArtists(track.artists || track.artist),
      album: String(track.album || '').trim(),
      source: String(track.source || '').trim().toLowerCase(),
      playlist: '',
      trigger: 'dsh_music:status'
    }
  }
  return null
}

/**
 * 从 dsh-music 的持久化状态文件（~/.dsh/dsh-music/state.json）增量同步手动播放的 recent 曲目，
 * 让用户在音乐面板手动点播的歌也能进入播歌历史。
 */
export function syncMusicRecentFromPlayerState(db, { musicStatePath = '' } = {}) {
  const file = getDefaultMusicStatePath(musicStatePath)
  try {
    if (!fs.existsSync(file)) return { synced: 0, skipped: true }
    const stat = fs.statSync(file)
    const raw = fs.readFileSync(file, 'utf8')
    const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = JSON.parse(clean)
    const recent = Array.isArray(parsed?.recent) ? parsed.recent : []
    if (!recent.length) return { synced: 0, skipped: false }

    const baseTs = Number(parsed?.updatedAt) > 0 ? Number(parsed.updatedAt) : Math.floor(stat.mtimeMs)
    const lastSyncRow = db.prepare("SELECT value FROM life_meta WHERE key = 'dsh_music_state_updated_at'").get()
    const lastSyncTs = lastSyncRow ? Number(lastSyncRow.value) || 0 : 0
    if (lastSyncTs > 0 && baseTs <= lastSyncTs) {
      return { synced: 0, skipped: true }
    }

    let synced = 0
    // recent[0] 通常为最近播放，按倒序间隔 10s 赋予顺序时间戳，避免与已有记录撞车
    const slice = recent.slice(0, 30)
    for (let i = 0; i < slice.length; i++) {
      const tr = slice[i]
      if (!tr || typeof tr !== 'object') continue
      const title = String(tr.name || tr.title || '').trim()
      if (!title) continue
      const uid = String(tr.uid || '').trim()
      const artists = normalizeArtists(tr.artists || tr.artist)
      const dedupKey = buildMusicDedupKey(uid, title, artists)
      // 若库里近 12 小时已有同一首歌，则不重复导入 state.json 里的静态 recent
      const existed = db.prepare(
        'SELECT 1 FROM music_plays WHERE dedup_key = ? AND played_at >= ? LIMIT 1'
      ).get(dedupKey, baseTs - 12 * 3600_000)
      if (existed) continue

      const playedAt = Math.max(1, baseTs - i * 10_000)
      const r = recordMusicPlay(db, {
        uid,
        title,
        artists,
        album: String(tr.album || '').trim(),
        source: String(tr.source || '').trim().toLowerCase(),
        trigger: 'dsh-music:recent',
        playedAt,
        dedupWindowMs: 0
      })
      if (r.ok && !r.deduped) synced += 1
    }

    db.prepare(
      "INSERT INTO life_meta (key, value) VALUES ('dsh_music_state_updated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(baseTs))
    return { synced, skipped: false }
  } catch {
    return { synced: 0, skipped: true }
  }
}

export function queryMusicHistory(db, {
  query = '',
  source = '',
  days = 0,
  limit = 20,
  topLimit = 10,
  nowMs = Date.now()
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20))
  const safeTop = Math.max(1, Math.min(30, Number(topLimit) || 10))
  const where = []
  const params = []

  const cleanQuery = String(query || '').trim()
  if (cleanQuery) {
    const like = `%${cleanQuery}%`
    where.push('(title LIKE ? OR artists LIKE ? OR album LIKE ? OR playlist LIKE ?)')
    params.push(like, like, like, like)
  }
  const cleanSource = String(source || '').trim().toLowerCase()
  if (cleanSource && cleanSource !== 'all') {
    where.push('source = ?')
    params.push(cleanSource)
  }
  const safeDays = Number(days)
  if (Number.isFinite(safeDays) && safeDays > 0) {
    where.push('played_at >= ?')
    params.push(nowMs - Math.floor(safeDays * 86_400_000))
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM music_plays ${whereSql}`).get(...params)
  const totalPlays = Number(totalRow?.cnt || 0)

  const recentRows = db.prepare(`
    SELECT id, played_at, uid, title, artists, album, source, playlist, trigger
    FROM music_plays
    ${whereSql}
    ORDER BY played_at DESC
    LIMIT ?
  `).all(...params, safeLimit)

  const topTracks = db.prepare(`
    SELECT title, artists, source, MAX(uid) AS uid, COUNT(*) AS playCount, MAX(played_at) AS lastPlayedAt
    FROM music_plays
    ${whereSql}
    GROUP BY dedup_key
    ORDER BY playCount DESC, lastPlayedAt DESC
    LIMIT ?
  `).all(...params, safeTop).map((r) => ({
    title: r.title,
    artists: r.artists,
    source: r.source,
    uid: r.uid,
    playCount: Number(r.playCount || 0),
    lastPlayedAt: formatDateTime(r.lastPlayedAt)
  }))

  const topArtists = db.prepare(`
    SELECT artists, COUNT(*) AS playCount, MAX(played_at) AS lastPlayedAt
    FROM music_plays
    ${whereSql ? `${whereSql} AND artists != ''` : "WHERE artists != ''"}
    GROUP BY artists
    ORDER BY playCount DESC, lastPlayedAt DESC
    LIMIT ?
  `).all(...params, safeTop).map((r) => ({
    artists: r.artists,
    playCount: Number(r.playCount || 0),
    lastPlayedAt: formatDateTime(r.lastPlayedAt)
  }))

  return {
    totalPlays,
    recent: recentRows.map((r) => ({
      id: r.id,
      playedAt: r.played_at,
      time: formatDateTime(r.played_at),
      uid: r.uid,
      title: r.title,
      artists: r.artists,
      album: r.album,
      source: r.source,
      playlist: r.playlist,
      trigger: r.trigger
    })),
    topTracks,
    topArtists
  }
}

export function deleteMusicPlay(db, id) {
  const cleanId = String(id || '').trim()
  if (!cleanId) return { ok: false, error: '缺少播歌记录 id' }
  const info = db.prepare('DELETE FROM music_plays WHERE id = ?').run(cleanId)
  return { ok: info.changes > 0, deleted: Number(info.changes || 0), id: cleanId }
}

/* ======================== 2. 外卖历史 ======================== */

export function recordTakeoutOrder(db, input = {}) {
  const shop = String(input.shop || input.store || '').trim().slice(0, 120)
  if (!shop) return { ok: false, error: '缺少外卖店铺名 shop' }

  const platform = String(input.platform || '淘宝闪购').trim().slice(0, 40) || '淘宝闪购'
  const items = normalizeItems(input.items || input.dishes || input.food)
  const price = roundMoney(input.price ?? input.amount)
  const notes = String(input.notes || input.taste || '').trim().slice(0, 300)
  const address = String(input.address || '').trim().slice(0, 200)
  const status = String(input.status || 'checkout').trim().slice(0, 32) || 'checkout'
  const source = String(input.source || 'jarvis').trim().slice(0, 32) || 'jarvis'
  const orderedAt = Number.isFinite(Number(input.orderedAt)) && Number(input.orderedAt) > 0
    ? Math.floor(Number(input.orderedAt))
    : Date.now()
  const dedupWindowMs = Number.isFinite(Number(input.dedupWindowMs))
    ? Math.max(0, Number(input.dedupWindowMs))
    : TAKEOUT_DEDUP_WINDOW_MS

  if (dedupWindowMs > 0) {
    const existing = db.prepare(`
      SELECT id, ordered_at, items, price, notes, address, status
      FROM takeout_orders
      WHERE platform = ? AND shop = ? AND ABS(ordered_at - ?) <= ?
      ORDER BY ordered_at DESC LIMIT 1
    `).get(platform, shop, orderedAt, dedupWindowMs)
    if (existing) {
      const nextItems = items || existing.items
      const nextPrice = price !== null ? price : existing.price
      const nextNotes = notes || existing.notes
      const nextAddress = address || existing.address
      const nextStatus = status || existing.status
      db.prepare(`
        UPDATE takeout_orders
        SET items = ?, price = ?, notes = ?, address = ?, status = ?
        WHERE id = ?
      `).run(nextItems, nextPrice, nextNotes, nextAddress, nextStatus, existing.id)
      return {
        ok: true,
        updated: true,
        id: existing.id,
        orderedAt: existing.ordered_at,
        time: formatDateTime(existing.ordered_at),
        platform,
        shop,
        items: nextItems,
        price: nextPrice,
        notes: nextNotes,
        address: nextAddress,
        status: nextStatus
      }
    }
  }

  const id = `to_${randomUUID().slice(0, 12)}`
  db.prepare(`
    INSERT INTO takeout_orders (id, ordered_at, platform, shop, items, price, notes, address, status, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, orderedAt, platform, shop, items, price, notes, address, status, source)

  return {
    ok: true,
    updated: false,
    id,
    orderedAt,
    time: formatDateTime(orderedAt),
    platform,
    shop,
    items,
    price,
    notes,
    address,
    status,
    source
  }
}

export function queryTakeoutHistory(db, {
  query = '',
  platform = '',
  days = 0,
  limit = 20,
  topLimit = 10,
  nowMs = Date.now()
} = {}) {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20))
  const safeTop = Math.max(1, Math.min(30, Number(topLimit) || 10))
  const where = []
  const params = []

  const cleanQuery = String(query || '').trim()
  if (cleanQuery) {
    const like = `%${cleanQuery}%`
    where.push('(shop LIKE ? OR items LIKE ? OR notes LIKE ? OR address LIKE ?)')
    params.push(like, like, like, like)
  }
  const cleanPlatform = String(platform || '').trim()
  if (cleanPlatform && cleanPlatform.toLowerCase() !== 'all') {
    where.push('platform LIKE ?')
    params.push(`%${cleanPlatform}%`)
  }
  const safeDays = Number(days)
  if (Number.isFinite(safeDays) && safeDays > 0) {
    where.push('ordered_at >= ?')
    params.push(nowMs - Math.floor(safeDays * 86_400_000))
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const agg = db.prepare(`
    SELECT COUNT(*) AS cnt, COALESCE(SUM(price), 0) AS totalSpent
    FROM takeout_orders
    ${whereSql}
  `).get(...params)

  const recentRows = db.prepare(`
    SELECT id, ordered_at, platform, shop, items, price, notes, address, status, source
    FROM takeout_orders
    ${whereSql}
    ORDER BY ordered_at DESC
    LIMIT ?
  `).all(...params, safeLimit)

  const topShops = db.prepare(`
    SELECT shop, platform, COUNT(*) AS orderCount, COALESCE(SUM(price), 0) AS totalSpent, MAX(ordered_at) AS lastOrderedAt
    FROM takeout_orders
    ${whereSql}
    GROUP BY shop, platform
    ORDER BY orderCount DESC, lastOrderedAt DESC
    LIMIT ?
  `).all(...params, safeTop).map((r) => ({
    shop: r.shop,
    platform: r.platform,
    orderCount: Number(r.orderCount || 0),
    totalSpent: Math.round(Number(r.totalSpent || 0) * 100) / 100,
    lastOrderedAt: formatDateTime(r.lastOrderedAt)
  }))

  return {
    totalOrders: Number(agg?.cnt || 0),
    totalSpent: Math.round(Number(agg?.totalSpent || 0) * 100) / 100,
    recent: recentRows.map((r) => ({
      id: r.id,
      orderedAt: r.ordered_at,
      time: formatDateTime(r.ordered_at),
      platform: r.platform,
      shop: r.shop,
      items: r.items,
      price: r.price === null || r.price === undefined ? null : Number(r.price),
      notes: r.notes,
      address: r.address,
      status: r.status,
      source: r.source
    })),
    topShops
  }
}

export function deleteTakeoutOrder(db, id) {
  const cleanId = String(id || '').trim()
  if (!cleanId) return { ok: false, error: '缺少外卖记录 id' }
  const info = db.prepare('DELETE FROM takeout_orders WHERE id = ?').run(cleanId)
  return { ok: info.changes > 0, deleted: Number(info.changes || 0), id: cleanId }
}

/* ======================== 3. Jarvis 工具定义 ======================== */

export function buildJarvisLifeHistoryTools({ dbPath = '', musicStatePath = '' } = {}) {
  const musicHistoryTool = {
    name: 'music_history',
    description:
      '查询或记录个人播歌历史流水（存本地 life-history.sqlite，自动同步 dsh-music 最近播放与 AI 娘点歌记录）。支持 action="recent"（最近听过的歌）、"search"（按歌名/歌手/歌单搜）、"stats"（最常听的歌与歌手排行）、"record"（手动补记一条）、"delete"（按 id 删一条）。用户问「我刚才/最近听了什么歌」「常听哪几首」时直接调用。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['recent', 'search', 'stats', 'record', 'delete'],
          description: '操作类型：recent（最近播放）| search（关键词检索）| stats（常听排行）| record（补记）| delete（删除），默认 recent'
        },
        query: { type: 'string', description: '检索关键词（歌名/歌手/专辑/歌单）' },
        source: { type: 'string', description: '可选：限定音源（netease/qq/bilibili/local/all）' },
        days: { type: 'integer', description: '可选：限定最近 N 天（如 7、30，0 表示全部）' },
        limit: { type: 'integer', description: '返回条数，默认 20，最大 100' },
        title: { type: 'string', description: 'action=record 时必填：歌名' },
        artists: { type: 'string', description: 'action=record 时可选：歌手' },
        album: { type: 'string', description: 'action=record 时可选：专辑' },
        playlist: { type: 'string', description: 'action=record 时可选：所属歌单' },
        id: { type: 'string', description: 'action=delete 时必填：记录 id' }
      }
    },
    async execute(args) {
      const action = String(args?.action || 'recent').trim().toLowerCase()
      const db = openLifeHistoryDb(dbPath)
      try {
        if (action === 'record') {
          return recordMusicPlay(db, {
            title: args?.title,
            artists: args?.artists,
            album: args?.album,
            source: args?.source,
            playlist: args?.playlist,
            trigger: 'manual'
          })
        }
        if (action === 'delete') {
          return deleteMusicPlay(db, args?.id)
        }
        const sync = syncMusicRecentFromPlayerState(db, { musicStatePath })
        const res = queryMusicHistory(db, {
          query: args?.query,
          source: args?.source,
          days: args?.days,
          limit: args?.limit
        })
        return { ok: true, action, syncedFromPlayer: sync.synced, ...res }
      } finally {
        try { db.close() } catch { /* ignore */ }
      }
    }
  }

  const takeoutHistoryTool = {
    name: 'takeout_history',
    description:
      '查询或记录个人点外卖历史流水（存本地 life-history.sqlite，与 Obsidian 饮食偏好分工：这里记每次具体点单流水，Obsidian 记长期忌口与红黑榜）。支持 action="recent"（近期点单）、"search"（按店名/菜品搜）、"stats"（常点店铺与消费统计）、"record"（到达结算页或用户点单后记一笔）、"delete"（按 id 删一条）。点外卖遇到「老规矩/上次那家/常点/这周吃了什么」时先查本工具，到达结算页汇报前顺手 record 记一笔。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['recent', 'search', 'stats', 'record', 'delete'],
          description: '操作类型：recent（最近点单）| search（搜店铺/菜品）| stats（常点统计）| record（记录一笔外卖）| delete（删除），默认 recent'
        },
        query: { type: 'string', description: '检索关键词（店名/菜品/备注）' },
        platform: { type: 'string', description: '平台名（如 淘宝闪购 / 美团 / 京东 / 饿了么），record 默认 淘宝闪购' },
        days: { type: 'integer', description: '可选：限定最近 N 天（如 7、30，0 表示全部）' },
        limit: { type: 'integer', description: '返回条数，默认 20，最大 100' },
        shop: { type: 'string', description: 'action=record 时必填：店铺名' },
        items: { type: 'string', description: 'action=record 时建议填写：点的菜品/饮品清单（逗号或顿号分隔）' },
        price: { type: 'number', description: 'action=record 时可选：实付金额（元）' },
        notes: { type: 'string', description: 'action=record 时可选：口味/规格备注（如 少糖去冰、不要香菜）' },
        address: { type: 'string', description: 'action=record 时可选：收货地址简述' },
        status: { type: 'string', description: 'action=record 时可选：checkout（待手动付款）| ordered（已下单），默认 checkout' },
        id: { type: 'string', description: 'action=delete 时必填：记录 id' }
      }
    },
    async execute(args) {
      const action = String(args?.action || 'recent').trim().toLowerCase()
      const db = openLifeHistoryDb(dbPath)
      try {
        if (action === 'record') {
          return recordTakeoutOrder(db, {
            platform: args?.platform,
            shop: args?.shop,
            items: args?.items,
            price: args?.price,
            notes: args?.notes,
            address: args?.address,
            status: args?.status || 'checkout',
            source: 'jarvis'
          })
        }
        if (action === 'delete') {
          return deleteTakeoutOrder(db, args?.id)
        }
        const res = queryTakeoutHistory(db, {
          query: args?.query,
          platform: args?.platform,
          days: args?.days,
          limit: args?.limit
        })
        return { ok: true, action, ...res }
      } finally {
        try { db.close() } catch { /* ignore */ }
      }
    }
  }

  return [musicHistoryTool, takeoutHistoryTool]
}
