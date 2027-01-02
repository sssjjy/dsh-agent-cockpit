/**
 * AI 娘专属多平台内容检索与精读工具（零外部 npm 依赖，零工作区污染）：
 * - reach_search：全网 / 小红书 / 微信公众号 / YouTube / X / Reddit / 知乎 / GitHub 免 Key 只读搜索
 * - reach_read：自动识别并深度读取 微信公众号文章、小红书笔记、YouTube 视频字幕、X/Twitter 推文、Reddit 讨论串及任意网页
 *
 * 网络策略：
 * - 通过 Windows 原生 curl.exe（自动继承 HTTP_PROXY / HTTPS_PROXY 与系统代理）发起请求，避免 Node undici 忽略代理超时；
 * - 国内站点（mp.weixin.qq.com / xiaohongshu.com / xhslink.com）默认直连（--noproxy '*'），海外站点走系统代理，自动降级回退。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const MOBILE_WECHAT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.48(0x18003030) NetType/WIFI Language/zh_CN'
const REDDIT_UA = 'windows:dsh-jarvis-reach:v1.0 (by /u/dsh_jarvis_reader)'

const CURL_BIN = process.platform === 'win32' ? 'curl.exe' : 'curl'

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function decodeHtmlEntities(input) {
  const s = String(input || '')
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return '' }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)) } catch { return '' }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
}

export function htmlToReadableText(html) {
  let s = String(html || '')
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ')
  s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)>/gi, '\n')
  s = s.replace(/<(h[1-6])[^>]*>/gi, '\n## ')
  s = s.replace(/<li[^>]*>/gi, '\n- ')
  s = s.replace(/<[^>]+>/g, '')
  s = decodeHtmlEntities(s)
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function clipText(text, maxChars = 6000) {
  const s = String(text || '').trim()
  if (s.length <= maxChars) return s
  return `${s.slice(0, maxChars)}\n…（已截断，原文共 ${s.length} 字符）`
}

export function decodeBingRedirectUrl(rawUrl) {
  const u = String(rawUrl || '').trim()
  if (!u) return ''
  try {
    const parsed = new URL(u)
    if (parsed.hostname.endsWith('bing.com') && parsed.pathname.startsWith('/ck/a')) {
      const encoded = parsed.searchParams.get('u') || ''
      if (encoded.startsWith('a1')) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4))
        const decoded = Buffer.from(b64 + pad, 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
  } catch {
    /* ignore */
  }
  return u
}

export function detectPlatform(rawUrl) {
  let u
  try {
    u = new URL(String(rawUrl || '').trim())
  } catch {
    return 'web'
  }
  const host = u.hostname.toLowerCase()
  if (host === 'mp.weixin.qq.com' || host.endsWith('.weixin.qq.com')) return 'wechat'
  if (host.includes('xiaohongshu.com') || host === 'xhslink.com' || host.endsWith('.xhslink.com')) return 'xiaohongshu'
  if (host === 'youtu.be' || host.includes('youtube.com')) return 'youtube'
  if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x'
  if (host.includes('reddit.com') || host === 'redd.it') return 'reddit'
  if (host.includes('zhihu.com')) return 'zhihu'
  return 'web'
}

export function extractYouTubeVideoId(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    const host = u.hostname.toLowerCase()
    if (host === 'youtu.be') {
      const id = u.pathname.replace(/^\/+/, '').split('/')[0]
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : ''
    }
    if (host.includes('youtube.com')) {
      const v = u.searchParams.get('v')
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v
      const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/)
      if (m) return m[1]
    }
  } catch {
    /* ignore */
  }
  return ''
}

export function parseBingRssItems(xml, limit = 6) {
  const items = []
  const text = String(xml || '')
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  let m
  while ((m = itemRe.exec(text)) !== null && items.length < limit) {
    const block = m[1]
    const getTag = (tag) => {
      const tm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
      return tm ? decodeHtmlEntities(tm[1]).trim() : ''
    }
    const title = getTag('title')
    const link = decodeBingRedirectUrl(getTag('link'))
    const snippet = getTag('description')
    const pubDate = getTag('pubDate')
    if (title || link) {
      items.push({ title, url: link, snippet, publishedAt: pubDate })
    }
  }
  return items
}

export function parseAtomFeedEntries(xml, limit = 15) {
  const text = String(xml || '')
  const feedTitleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const feedTitle = feedTitleMatch ? decodeHtmlEntities(feedTitleMatch[1]).trim() : ''
  const entries = []
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi
  let m
  while ((m = entryRe.exec(text)) !== null && entries.length < limit) {
    const block = m[1]
    const getTag = (tag) => {
      const tm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'))
      return tm ? decodeHtmlEntities(tm[1]).trim() : ''
    }
    const linkMatch = block.match(/<link[^>]*href="([^"]+)"/i)
    const authorMatch = block.match(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/i)
    const title = getTag('title')
    const rawContent = getTag('content') || getTag('summary')
    const body = htmlToReadableText(rawContent)
    entries.push({
      title,
      author: authorMatch ? decodeHtmlEntities(authorMatch[1]).trim() : '',
      url: linkMatch ? decodeHtmlEntities(linkMatch[1]) : '',
      updated: getTag('updated') || getTag('published'),
      content: body,
    })
  }
  return { feedTitle, entries }
}

export function parseWechatArticleHtml(html, url = '') {
  const s = String(html || '')
  const titleMatch =
    s.match(/<h1[^>]*id=["']activity-name["'][^>]*>([\s\S]*?)<\/h1>/i)
    || s.match(/var\s+msg_title\s*=\s*["']([^"']+)["']/i)
    || s.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i)
  const authorMatch =
    s.match(/<a[^>]*id=["']js_name["'][^>]*>([\s\S]*?)<\/a>/i)
    || s.match(/var\s+nickname\s*=\s*["']([^"']+)["']/i)
    || s.match(/<meta[^>]*name=["']author["'][^>]*content=["']([^"']+)["']/i)
  const timeMatch =
    s.match(/<em[^>]*id=["']publish_time["'][^>]*>([\s\S]*?)<\/em>/i)
    || s.match(/var\s+ct\s*=\s*["']?(\d{10})["']?/i)

  let contentHtml = ''
  const contentStart = s.search(/<div[^>]*id=["']js_content["'][^>]*>/i)
  if (contentStart >= 0) {
    const afterOpen = s.slice(contentStart)
    const endMarker = afterOpen.search(/<script[^>]*>|<div[^>]*id=["']js_tags["']|<div[^>]*class=["'][^"']*rich_media_tool/i)
    contentHtml = endMarker > 0 ? afterOpen.slice(0, endMarker) : afterOpen.slice(0, 120000)
  }

  let publishedAt = ''
  if (timeMatch) {
    const rawT = decodeHtmlEntities(timeMatch[1]).trim()
    if (/^\d{10}$/.test(rawT)) {
      publishedAt = new Date(Number(rawT) * 1000).toISOString().slice(0, 16).replace('T', ' ')
    } else {
      publishedAt = rawT
    }
  }

  const title = titleMatch ? htmlToReadableText(titleMatch[1]) : ''
  const author = authorMatch ? htmlToReadableText(authorMatch[1]) : ''
  const content = htmlToReadableText(contentHtml)
  const blocked = !content && /环境异常|完成验证|此内容因违规无法查看|访问过于频繁/.test(s)
  return { url, title, author, publishedAt, content, blocked }
}

function extractBalancedJson(source, startIdx) {
  const s = String(source || '')
  let idx = startIdx
  while (idx < s.length && s[idx] !== '{' && s[idx] !== '[') idx++
  if (idx >= s.length) return ''
  const openCh = s[idx]
  const closeCh = openCh === '{' ? '}' : ']'
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = idx; i < s.length; i++) {
    const ch = s[i]
    if (inStr) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === openCh) depth += 1
    else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return s.slice(idx, i + 1)
    }
  }
  return ''
}

export function parseXiaohongshuHtml(html, url = '') {
  const s = String(html || '')
  let title = ''
  let author = ''
  let desc = ''
  let tags = []
  let stats = {}

  const stateIdx = s.indexOf('window.__INITIAL_STATE__=')
  if (stateIdx >= 0) {
    const rawJson = extractBalancedJson(s, stateIdx + 'window.__INITIAL_STATE__='.length)
    if (rawJson) {
      try {
        const sanitized = rawJson.replace(/:\s*undefined\b/g, ': null')
        const state = JSON.parse(sanitized)
        const noteMap = state?.note?.noteDetailMap || {}
        const firstKey = Object.keys(noteMap)[0]
        const note = firstKey ? (noteMap[firstKey]?.note || noteMap[firstKey]) : (state?.note?.note || null)
        if (note && typeof note === 'object') {
          title = String(note.title || '').trim()
          desc = String(note.desc || '').trim()
          author = String(note.user?.nickname || note.user?.nickName || '').trim()
          if (Array.isArray(note.tagList)) {
            tags = note.tagList.map((t) => String(t?.name || '').trim()).filter(Boolean)
          }
          if (note.interactInfo) {
            stats = {
              likes: note.interactInfo.likedCount || '',
              collects: note.interactInfo.collectedCount || '',
              comments: note.interactInfo.commentCount || '',
            }
          }
        }
      } catch {
        /* fallback to meta tags */
      }
    }
  }

  if (!title) {
    const m = s.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i)
      || s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
    if (m) title = decodeHtmlEntities(m[1]).replace(/\s*[-–—]\s*小红书.*$/, '').trim()
  }
  if (!desc) {
    const m = s.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i)
      || s.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i)
    if (m) desc = decodeHtmlEntities(m[1]).trim()
  }

  return { url, title, author, content: desc, tags, stats }
}

export function parseYouTubeCaptions(rawText) {
  const s = String(rawText || '').trim()
  if (!s) return ''
  // JSON3 格式
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s)
      const events = Array.isArray(obj.events) ? obj.events : []
      const lines = []
      for (const ev of events) {
        if (!Array.isArray(ev.segs)) continue
        const txt = ev.segs.map((g) => String(g?.utf8 || '')).join('').replace(/\s+/g, ' ').trim()
        if (!txt) continue
        const sec = Math.floor(Number(ev.tStartMs || 0) / 1000)
        const mm = String(Math.floor(sec / 60)).padStart(2, '0')
        const ss = String(sec % 60).padStart(2, '0')
        lines.push(`[${mm}:${ss}] ${txt}`)
      }
      return lines.join('\n')
    } catch {
      /* fallback to XML */
    }
  }
  // TimedText XML (<text start="1.2" dur="3.4">...</text> 或 <p t="1200">...)
  const lines = []
  const reText = /<text[^>]*start="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/gi
  let m
  while ((m = reText.exec(s)) !== null) {
    const sec = Math.floor(Number(m[1]) || 0)
    const mm = String(Math.floor(sec / 60)).padStart(2, '0')
    const ss = String(sec % 60).padStart(2, '0')
    const txt = decodeHtmlEntities(m[2]).replace(/\s+/g, ' ').trim()
    if (txt) lines.push(`[${mm}:${ss}] ${txt}`)
  }
  if (lines.length) return lines.join('\n')
  const reP = /<p[^>]*t="(\d+)"[^>]*>([\s\S]*?)<\/p>/gi
  while ((m = reP.exec(s)) !== null) {
    const sec = Math.floor(Number(m[1]) / 1000)
    const mm = String(Math.floor(sec / 60)).padStart(2, '0')
    const ss = String(sec % 60).padStart(2, '0')
    const txt = htmlToReadableText(m[2]).replace(/\s+/g, ' ').trim()
    if (txt) lines.push(`[${mm}:${ss}] ${txt}`)
  }
  return lines.join('\n')
}

async function defaultHttpFetch(url, opts = {}) {
  const timeoutSec = Math.max(3, Math.min(25, Math.ceil((opts.timeoutMs || 12000) / 1000)))
  const args = ['-sS', '-L', '--max-time', String(timeoutSec), '-w', '\n__DSH_STATUS__:%{http_code}\n__DSH_FINAL_URL__:%{url_effective}']
  if (opts.noProxy) {
    args.push('--noproxy', '*')
  }
  const method = String(opts.method || 'GET').toUpperCase()
  if (method !== 'GET') args.push('-X', method)
  const headers = Object.assign({ 'User-Agent': opts.userAgent || CHROME_UA }, opts.headers || {})
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null && v !== '') args.push('-H', `${k}: ${v}`)
  }
  if (opts.body !== undefined) {
    args.push('--data-binary', '@-')
  }
  args.push(url)

  return new Promise((resolve) => {
    const child = execFile(
      CURL_BIN,
      args,
      { maxBuffer: 6 * 1024 * 1024, timeout: (timeoutSec + 3) * 1000, windowsHide: true },
      (err, stdout, stderr) => {
        const raw = String(stdout || '')
        const statusIdx = raw.lastIndexOf('\n__DSH_STATUS__:')
        if (statusIdx >= 0) {
          const body = raw.slice(0, statusIdx)
          const meta = raw.slice(statusIdx)
          const stMatch = meta.match(/__DSH_STATUS__:(\d+)/)
          const urlMatch = meta.match(/__DSH_FINAL_URL__:([^\r\n]+)/)
          const status = stMatch ? Number(stMatch[1]) : 0
          resolve({
            ok: status >= 200 && status < 400,
            status,
            finalUrl: urlMatch ? urlMatch[1].trim() : url,
            text: body,
            error: err ? String(stderr || err.message || err).trim() : '',
          })
          return
        }
        resolve({
          ok: false,
          status: 0,
          finalUrl: url,
          text: raw,
          error: err ? String(stderr || err.message || err).trim() : 'empty response',
        })
      },
    )
    if (opts.body !== undefined && child.stdin) {
      try {
        child.stdin.write(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
        child.stdin.end()
      } catch {
        /* ignore */
      }
    }
  })
}

async function fetchViaJina(httpFetch, targetUrl, timeoutMs = 14000) {
  const jinaUrl = `https://r.jina.ai/${targetUrl}`
  const res = await httpFetch(jinaUrl, {
    timeoutMs,
    headers: { Accept: 'text/markdown, text/plain;q=0.9' },
  })
  if (!res.ok || !res.text) return null
  const text = res.text.trim()
  if (/Target URL returned error 403|whoa there, pardner|Just a moment\.\.\./i.test(text) && text.length < 1500) {
    return null
  }
  return text
}

function pickCaptionTrack(tracks, preferLang = 'zh') {
  if (!Array.isArray(tracks) || !tracks.length) return null
  const pref = String(preferLang || 'zh').toLowerCase()
  const score = (tr) => {
    const code = String(tr?.languageCode || '').toLowerCase()
    const isAsr = tr?.kind === 'asr'
    let s = 0
    if (pref.startsWith('zh')) {
      if (code === 'zh-hans' || code === 'zh-cn') s += 100
      else if (code === 'zh' || code === 'zh-hant' || code === 'zh-tw' || code === 'zh-hk') s += 90
      else if (code.startsWith('en')) s += 50
      else s += 10
    } else if (code.startsWith(pref)) {
      s += 100
    } else if (code.startsWith('en')) {
      s += 60
    } else if (code.startsWith('zh')) {
      s += 50
    } else {
      s += 10
    }
    if (!isAsr) s += 15
    return s
  }
  return tracks.slice().sort((a, b) => score(b) - score(a))[0]
}

async function readYouTube(httpFetch, url, maxChars, preferLang) {
  const videoId = extractYouTubeVideoId(url)
  if (!videoId) {
    const md = await fetchViaJina(httpFetch, url)
    return md
      ? { ok: true, platform: 'youtube', url, content: clipText(md, maxChars), via: 'jina' }
      : { ok: false, platform: 'youtube', url, error: '无法从链接中识别 11 位 YouTube 视频 ID' }
  }

  let title = ''
  let channel = ''
  let lengthSec = 0
  let description = ''
  let tracks = []

  // 1. 优先 Innertube Player API（ANDROID 20.10.38 / IOS 20.10.4，免 yt-dlp 直接拿完整 captionTracks）
  for (const [clientName, clientVersion] of [['ANDROID', '20.10.38'], ['IOS', '20.10.4']]) {
    if (tracks.length) break
    const playerRes = await httpFetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      timeoutMs: 12000,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId,
        context: {
          client: {
            clientName,
            clientVersion,
            hl: preferLang.startsWith('zh') ? 'zh-CN' : 'en',
          },
        },
      }),
    })
    if (playerRes.ok && playerRes.text) {
      try {
        const data = JSON.parse(playerRes.text)
        if (!title) title = String(data?.videoDetails?.title || '')
        if (!channel) channel = String(data?.videoDetails?.author || '')
        if (!lengthSec) lengthSec = Number(data?.videoDetails?.lengthSeconds || 0)
        if (!description) description = String(data?.videoDetails?.shortDescription || '')
        tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []
      } catch {
        /* try next client */
      }
    }
  }

  // 2. 回退 watch 页面提取 ytInitialPlayerResponse
  if (!tracks.length) {
    const watchRes = await httpFetch(`https://www.youtube.com/watch?v=${videoId}`, {
      timeoutMs: 12000,
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    })
    if (watchRes.ok && watchRes.text) {
      const marker = 'ytInitialPlayerResponse = '
      const idx = watchRes.text.indexOf(marker)
      if (idx >= 0) {
        const rawJson = extractBalancedJson(watchRes.text, idx + marker.length)
        if (rawJson) {
          try {
            const data = JSON.parse(rawJson)
            if (!title) title = String(data?.videoDetails?.title || '')
            if (!channel) channel = String(data?.videoDetails?.author || '')
            if (!lengthSec) lengthSec = Number(data?.videoDetails?.lengthSeconds || 0)
            if (!description) description = String(data?.videoDetails?.shortDescription || '')
            tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  let transcript = ''
  let captionLang = ''
  const chosen = pickCaptionTrack(tracks, preferLang)
  if (chosen && chosen.baseUrl) {
    captionLang = String(chosen.languageCode || '')
    // 直接拉取原生 XML/TimedText（ANDROID/IOS 客户端返回的 baseUrl 直接可用；空时再尝试 fmt=json3）
    const xmlRes = await httpFetch(chosen.baseUrl, { timeoutMs: 12000 })
    if (xmlRes.ok && xmlRes.text) {
      transcript = parseYouTubeCaptions(xmlRes.text)
    }
    if (!transcript) {
      const capUrl = chosen.baseUrl.includes('fmt=') ? chosen.baseUrl : `${chosen.baseUrl}&fmt=json3`
      const capRes = await httpFetch(capUrl, { timeoutMs: 12000 })
      if (capRes.ok && capRes.text) transcript = parseYouTubeCaptions(capRes.text)
    }
  }

  const headerParts = [
    title ? `标题：${title}` : '',
    channel ? `频道：${channel}` : '',
    lengthSec ? `时长：${Math.floor(lengthSec / 60)}分${lengthSec % 60}秒` : '',
    captionLang ? `字幕语言：${captionLang}` : '字幕：该视频暂无可用字幕轨道',
  ].filter(Boolean)

  const body = transcript
    ? `${headerParts.join(' | ')}\n\n【视频字幕逐字稿】\n${transcript}`
    : `${headerParts.join(' | ')}\n\n【视频简介】\n${description || '（无简介）'}`

  return {
    ok: Boolean(title || transcript || description),
    platform: 'youtube',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    title,
    channel,
    captionLang,
    hasTranscript: Boolean(transcript),
    content: clipText(body, maxChars),
  }
}

async function readXPost(httpFetch, url, maxChars) {
  const m = String(url).match(/(?:x\.com|twitter\.com)\/([A-Za-z0-9_]+)(?:\/status\/(\d+))?/i)
  if (m) {
    const user = m[1]
    const statusId = m[2] || ''
    const apiUrl = statusId
      ? `https://api.fxtwitter.com/${user}/status/${statusId}`
      : `https://api.fxtwitter.com/${user}`
    const res = await httpFetch(apiUrl, { timeoutMs: 10000 })
    if (res.ok && res.text) {
      try {
        const data = JSON.parse(res.text)
        if (data.tweet) {
          const tw = data.tweet
          const lines = [
            `作者：${tw.author?.name || user} (@${tw.author?.screen_name || user})`,
            tw.created_at ? `时间：${tw.created_at}` : '',
            `互动：赞 ${tw.likes ?? 0} · 转 ${tw.retweets ?? 0} · 评 ${tw.replies ?? 0}${tw.views ? ` · 浏览 ${tw.views}` : ''}`,
            '',
            tw.text || '',
          ]
          if (tw.article && (tw.article.title || tw.article.preview_text)) {
            lines.push('', `【X 长文】${tw.article.title || ''}`, tw.article.preview_text || '')
          }
          if (tw.quote && tw.quote.text) {
            lines.push('', `【引用推文 @${tw.quote.author?.screen_name || ''}】`, tw.quote.text)
          }
          return {
            ok: true,
            platform: 'x',
            url,
            author: tw.author?.screen_name || user,
            via: 'fxtwitter',
            content: clipText(lines.filter((x) => x !== undefined).join('\n'), maxChars),
          }
        }
        if (data.user) {
          const u = data.user
          const bio = `账号：${u.name || user} (@${u.screen_name || user})\n粉丝：${u.followers ?? 0} · 推文：${u.tweets ?? 0}\n简介：${u.description || ''}`
          return { ok: true, platform: 'x', url, author: u.screen_name || user, via: 'fxtwitter', content: clipText(bio, maxChars) }
        }
      } catch {
        /* fallback */
      }
    }
  }
  const md = await fetchViaJina(httpFetch, url)
  if (md) return { ok: true, platform: 'x', url, via: 'jina', content: clipText(md, maxChars) }
  return { ok: false, platform: 'x', url, error: '无法读取该 X/Twitter 链接（可能为私密账号或已被删除）' }
}

async function readReddit(httpFetch, url, maxChars) {
  let cleanUrl = String(url || '').trim().split('?')[0].replace(/\/+$/, '')
  if (!cleanUrl.endsWith('.rss')) cleanUrl = `${cleanUrl}/.rss`
  const rssRes = await httpFetch(cleanUrl, { timeoutMs: 12000, userAgent: REDDIT_UA })
  if (rssRes.ok && rssRes.text && rssRes.text.includes('<entry>')) {
    const parsed = parseAtomFeedEntries(rssRes.text, 16)
    const parts = [parsed.feedTitle ? `主题：${parsed.feedTitle}` : '']
    parsed.entries.forEach((e, idx) => {
      const head = idx === 0
        ? `【主贴】${e.title || ''} (${e.author || 'anonymous'})`
        : `【评论 #${idx}】${e.author || 'anonymous'}`
      parts.push(`${head}\n${e.content || '(无正文)'}`)
    })
    return {
      ok: true,
      platform: 'reddit',
      url,
      title: parsed.feedTitle,
      entryCount: parsed.entries.length,
      via: 'reddit-rss',
      content: clipText(parts.filter(Boolean).join('\n\n'), maxChars),
    }
  }
  const md = await fetchViaJina(httpFetch, url)
  if (md) return { ok: true, platform: 'reddit', url, via: 'jina', content: clipText(md, maxChars) }
  return { ok: false, platform: 'reddit', url, error: 'Reddit 通道暂不可达，建议用 reach_search(platform="reddit") 检索摘要' }
}

async function readWechat(httpFetch, url, maxChars) {
  const direct = await httpFetch(url, {
    timeoutMs: 12000,
    noProxy: true,
    userAgent: MOBILE_WECHAT_UA,
    headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' },
  })
  if (direct.ok && direct.text) {
    const parsed = parseWechatArticleHtml(direct.text, direct.finalUrl || url)
    if (parsed.content && !parsed.blocked) {
      const header = [
        parsed.title ? `标题：${parsed.title}` : '',
        parsed.author ? `公众号：${parsed.author}` : '',
        parsed.publishedAt ? `发布时间：${parsed.publishedAt}` : '',
      ].filter(Boolean).join(' | ')
      return {
        ok: true,
        platform: 'wechat',
        url: parsed.url,
        title: parsed.title,
        author: parsed.author,
        via: 'direct-html',
        content: clipText(`${header}\n\n${parsed.content}`, maxChars),
      }
    }
  }
  const md = await fetchViaJina(httpFetch, url)
  if (md) return { ok: true, platform: 'wechat', url, via: 'jina', content: clipText(md, maxChars) }
  return {
    ok: false,
    platform: 'wechat',
    url,
    error: '微信公众号触发了临时环境验证或文章已删除，无法直接读取全文',
  }
}

async function readXiaohongshu(httpFetch, url, maxChars) {
  const direct = await httpFetch(url, {
    timeoutMs: 12000,
    noProxy: true,
    userAgent: CHROME_UA,
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: 'https://www.xiaohongshu.com/',
    },
  })
  const finalUrl = direct.finalUrl || url
  if (direct.ok && direct.text) {
    const parsed = parseXiaohongshuHtml(direct.text, finalUrl)
    if (parsed.title || parsed.content) {
      const statStr = parsed.stats && (parsed.stats.likes || parsed.stats.collects)
        ? `互动：赞 ${parsed.stats.likes || 0} · 藏 ${parsed.stats.collects || 0} · 评 ${parsed.stats.comments || 0}`
        : ''
      const header = [
        parsed.title ? `标题：${parsed.title}` : '',
        parsed.author ? `博主：${parsed.author}` : '',
        statStr,
        parsed.tags?.length ? `标签：${parsed.tags.map((t) => `#${t}`).join(' ')}` : '',
      ].filter(Boolean).join('\n')
      return {
        ok: true,
        platform: 'xiaohongshu',
        url: finalUrl,
        title: parsed.title,
        author: parsed.author,
        via: 'direct-state',
        content: clipText(`${header}\n\n${parsed.content || '（页面仅返回标题，正文可能需登录查看）'}`, maxChars),
      }
    }
  }
  const md = await fetchViaJina(httpFetch, finalUrl)
  if (md) return { ok: true, platform: 'xiaohongshu', url: finalUrl, via: 'jina', content: clipText(md, maxChars) }
  return {
    ok: false,
    platform: 'xiaohongshu',
    url: finalUrl,
    error: '小红书该笔记受登录墙限制未能提取正文，可改用 reach_search(platform="xiaohongshu") 搜同类攻略摘要',
  }
}

export function buildJarvisWebReachTools({ httpFetch = defaultHttpFetch } = {}) {
  const reachSearch = {
    name: 'reach_search',
    description:
      '免 API Key 的全网与多平台内容搜索（支持全网、小红书攻略、微信公众号文章、YouTube 视频、X/Twitter、Reddit 讨论、知乎、GitHub）。返回标题、真实链接与摘要，拿到链接后可紧接着调用 reach_read 精读正文或视频字幕。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词（中文或英文）' },
        platform: {
          type: 'string',
          enum: ['all', 'xiaohongshu', 'wechat', 'youtube', 'x', 'reddit', 'zhihu', 'github'],
          description: '限定平台：all（全网，默认）、xiaohongshu（小红书）、wechat（微信公众号）、youtube、x（Twitter/X）、reddit、zhihu（知乎）、github',
        },
        limit: { type: 'integer', description: '返回结果数（1-10，默认 6）' },
      },
      required: ['query'],
    },
    async execute(args) {
      const query = String(args?.query || '').trim()
      if (!query) return { ok: false, error: '请提供搜索关键词 query' }
      const platform = String(args?.platform || 'all').trim().toLowerCase()
      const limit = clampInt(args?.limit, 1, 10, 6)

      const isCnPlatform = platform === 'xiaohongshu' || platform === 'wechat' || platform === 'zhihu'
      const hasCjk = /[\u4e00-\u9fff]/.test(query)
      const sitePrefix = {
        xiaohongshu: '小红书 ',
        wechat: 'site:mp.weixin.qq.com ',
        youtube: 'site:youtube.com ',
        x: 'site:x.com ',
        reddit: 'site:reddit.com ',
        zhihu: 'site:zhihu.com ',
        github: 'site:github.com ',
      }[platform] || ''

      const fullQuery = `${sitePrefix}${query}`.trim()
      const useCnBing = isCnPlatform || (platform === 'all' && hasCjk)
      const bingHost = useCnBing ? 'https://cn.bing.com' : 'https://www.bing.com'
      const bingUrl = `${bingHost}/search?q=${encodeURIComponent(fullQuery)}&format=rss&count=${limit}`
      let res = await httpFetch(bingUrl, { timeoutMs: 12000, noProxy: useCnBing })
      let results = res.ok && res.text ? parseBingRssItems(res.text, limit) : []

      // 若带 site: 限定无命中，退回「平台名 + 关键词」提高召回率
      if (!results.length && sitePrefix.startsWith('site:')) {
        const altLabel = {
          wechat: '微信公众号 ',
          youtube: 'YouTube ',
          x: 'Twitter ',
          reddit: 'Reddit ',
          zhihu: '知乎 ',
          github: 'GitHub ',
        }[platform] || ''
        if (altLabel) {
          const altUrl = `${bingHost}/search?q=${encodeURIComponent(altLabel + query)}&format=rss&count=${limit}`
          res = await httpFetch(altUrl, { timeoutMs: 12000, noProxy: useCnBing })
          results = res.ok && res.text ? parseBingRssItems(res.text, limit) : []
        }
      }

      if (!res.ok && !results.length) {
        return { ok: false, platform, query, error: `搜索请求失败（HTTP ${res.status}）${res.error ? `：${res.error}` : ''}` }
      }
      return {
        ok: true,
        platform,
        via: useCnBing ? 'cn-bing-rss' : 'bing-rss',
        query,
        count: results.length,
        results,
      }
    },
  }

  const reachRead = {
    name: 'reach_read',
    description:
      '跨平台链接深度精读工具：自动识别并提取微信公众号文章（mp.weixin.qq.com）、小红书笔记（xiaohongshu.com / xhslink.com）、YouTube 视频字幕逐字稿（youtube.com / youtu.be）、X/Twitter 推文与长文（x.com / twitter.com）、Reddit 讨论串与热评（reddit.com）以及任意网页正文。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要读取的完整 URL 链接' },
        maxChars: { type: 'integer', description: '返回最大字符数（默认 6000，最高 14000）' },
        lang: { type: 'string', description: 'YouTube 字幕优先语言代码，默认 zh（中文优先，回退英文）' },
      },
      required: ['url'],
    },
    async execute(args) {
      const url = String(args?.url || '').trim()
      if (!/^https?:\/\//i.test(url)) {
        return { ok: false, error: '请提供以 http:// 或 https:// 开头的有效链接' }
      }
      const maxChars = clampInt(args?.maxChars, 800, 14000, 6000)
      const lang = String(args?.lang || 'zh').trim() || 'zh'
      const platform = detectPlatform(url)

      if (platform === 'wechat') return readWechat(httpFetch, url, maxChars)
      if (platform === 'xiaohongshu') return readXiaohongshu(httpFetch, url, maxChars)
      if (platform === 'youtube') return readYouTube(httpFetch, url, maxChars, lang)
      if (platform === 'x') return readXPost(httpFetch, url, maxChars)
      if (platform === 'reddit') return readReddit(httpFetch, url, maxChars)

      // 通用网页 / 知乎 / GitHub / 博客：优先 Jina Reader 清洗 Markdown，失败回退直连 HTML 提取
      const md = await fetchViaJina(httpFetch, url)
      if (md) {
        return { ok: true, platform, url, via: 'jina', content: clipText(md, maxChars) }
      }
      const direct = await httpFetch(url, { timeoutMs: 12000, noProxy: platform === 'zhihu' })
      if (direct.ok && direct.text) {
        return {
          ok: true,
          platform,
          url: direct.finalUrl || url,
          via: 'direct-html',
          content: clipText(htmlToReadableText(direct.text), maxChars),
        }
      }
      return { ok: false, platform, url, error: `页面读取失败（HTTP ${direct.status}）${direct.error ? `：${direct.error}` : ''}` }
    },
  }

  return [reachSearch, reachRead]
}
