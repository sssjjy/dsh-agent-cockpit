import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules', '.screenshots', '.workbuddy'])
const PROTECTED_TOP_DIRS = new Set(['dsh 记忆'])
const MAX_SCAN_FILES = 1500
const MAX_SNAPSHOTS = 40
const MAX_READ_CHARS = 6000

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function isDir(p) {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function isFile(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

function formatTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function detectObsidianVault() {
  const candidates = []
  try {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    candidates.push(path.join(appData, 'obsidian', 'obsidian.json'))
    candidates.push(path.join(os.homedir(), 'Library', 'Application Support', 'obsidian', 'obsidian.json'))
  } catch { /* ignore */ }
  for (const cfgFile of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
      const vaults = data && data.vaults ? data.vaults : {}
      let first = ''
      for (const id of Object.keys(vaults)) {
        const item = vaults[id]
        if (!item || typeof item.path !== 'string' || !item.path) continue
        if (item.open && isDir(item.path)) return item.path
        if (!first && isDir(item.path)) first = item.path
      }
      if (first) return first
    } catch { /* ignore */ }
  }
  return ''
}

export function resolveObsidianVaultPath(explicitVaultPath = '') {
  const direct = String(explicitVaultPath || '').trim()
  if (direct) return isDir(direct) ? path.resolve(direct) : ''
  const cfgPath = path.join(getDshHome(), 'obsidian-panel', 'config.json')
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
    const v = raw && typeof raw.vault === 'string' ? raw.vault.trim() : ''
    if (v && isDir(v)) return path.resolve(v)
  } catch { /* fall through */ }
  const detected = detectObsidianVault()
  return detected && isDir(detected) ? path.resolve(detected) : ''
}

function normalizeRel(raw) {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
}

function isProtectedRel(rel) {
  const top = normalizeRel(rel).split('/')[0]?.toLowerCase() || ''
  return PROTECTED_TOP_DIRS.has(top)
}

function resolveInsideVault(vaultRoot, relPath) {
  const clean = normalizeRel(relPath)
  if (!clean || clean.split('/').some((seg) => seg === '..' || seg === '.')) return null
  const abs = path.resolve(vaultRoot, clean)
  const rootNorm = path.resolve(vaultRoot)
  if (abs === rootNorm) return null
  const prefix = rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep
  if (!abs.toLowerCase().startsWith(prefix.toLowerCase())) return null
  return { abs, rel: path.relative(rootNorm, abs).replace(/\\/g, '/') }
}

function cleanFileSegment(raw) {
  return String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .slice(0, 120)
}

function ensureMdRel(rel) {
  const norm = normalizeRel(rel)
  if (!norm) return ''
  return /\.md$/i.test(norm) ? norm : `${norm}.md`
}

function walkVaultMarkdown(vaultRoot, { folder = '', includeProtected = false } = {}) {
  const files = []
  const folders = []
  let startDir = vaultRoot
  let startRel = ''
  if (folder) {
    const resolved = resolveInsideVault(vaultRoot, folder)
    if (!resolved || !isDir(resolved.abs)) return { files, folders }
    startDir = resolved.abs
    startRel = resolved.rel
  }

  function visit(dirAbs, dirRel, depth) {
    if (files.length >= MAX_SCAN_FILES || depth > 10) return
    let entries
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (files.length >= MAX_SCAN_FILES) break
      const name = ent.name
      if (!name || name.startsWith('.')) continue
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        const childRel = dirRel ? `${dirRel}/${name}` : name
        if (!includeProtected && isProtectedRel(childRel)) continue
        folders.push(childRel)
        visit(path.join(dirAbs, name), childRel, depth + 1)
      } else if (ent.isFile() && /\.md$/i.test(name)) {
        const childAbs = path.join(dirAbs, name)
        const childRel = dirRel ? `${dirRel}/${name}` : name
        try {
          const st = fs.statSync(childAbs)
          files.push({
            rel: childRel,
            abs: childAbs,
            name: name.replace(/\.md$/i, ''),
            size: st.size,
            mtimeMs: st.mtimeMs
          })
        } catch { /* ignore */ }
      }
    }
  }

  visit(startDir, startRel, 0)
  return { files, folders }
}

function extractHeadings(md) {
  const out = []
  for (const line of String(md || '').split(/\r?\n/)) {
    const m = /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (m) out.push({ level: m[1].length, text: m[2].slice(0, 100) })
    if (out.length >= 24) break
  }
  return out
}

function extractTags(md) {
  const tags = new Set()
  const cleaned = String(md || '').replace(/```[\s\S]*?```/g, ' ')
  // frontmatter tags
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(cleaned)
  if (fm) {
    const inlineArr = /tags\s*:\s*\[([^\]]+)\]/i.exec(fm[1])
    if (inlineArr) {
      for (const part of inlineArr[1].split(',')) {
        const t = part.trim().replace(/^['"#]+|['"]+$/g, '')
        if (t) tags.add(`#${t}`)
      }
    }
  }
  const re = /(?:^|[\s(（【])#([A-Za-z0-9_\-\u4e00-\u9fff][A-Za-z0-9_\-/\u4e00-\u9fff]{0,40})/g
  let m
  while ((m = re.exec(cleaned)) !== null) {
    tags.add(`#${m[1]}`)
    if (tags.size >= 30) break
  }
  return Array.from(tags)
}

function extractOutlinks(md) {
  const links = new Set()
  const re = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g
  let m
  while ((m = re.exec(String(md || ''))) !== null) {
    const target = m[1].trim()
    if (target) links.add(target)
    if (links.size >= 40) break
  }
  return Array.from(links)
}

function resolveNoteTarget(vaultRoot, rawPath) {
  const raw = normalizeRel(rawPath)
  if (!raw) return null
  // 1. 直接按相对路径匹配（带或不带 .md）
  const directCand = resolveInsideVault(vaultRoot, ensureMdRel(raw))
  if (directCand && isFile(directCand.abs)) {
    return {
      rel: directCand.rel,
      abs: directCand.abs,
      name: path.basename(directCand.rel, path.extname(directCand.rel))
    }
  }
  // 2. 按笔记名（[[双链]]风格）全局查找唯一匹配
  const targetLow = raw.replace(/\.md$/i, '').toLowerCase()
  const { files } = walkVaultMarkdown(vaultRoot, { includeProtected: true })
  const exactName = files.filter((f) => f.name.toLowerCase() === targetLow || f.rel.replace(/\.md$/i, '').toLowerCase() === targetLow)
  if (exactName.length === 1) return exactName[0]
  if (exactName.length > 1) {
    exactName.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return exactName[0]
  }
  return null
}

function savePreEditSnapshot(snapshotDir, relPath, oldContent) {
  try {
    fs.mkdirSync(snapshotDir, { recursive: true })
    const safeSlug = normalizeRel(relPath).replace(/[^A-Za-z0-9\u4e00-\u9fff._-]+/g, '_').slice(0, 80)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const snapFile = path.join(snapshotDir, `${stamp}__${safeSlug}`)
    fs.writeFileSync(snapFile, oldContent, 'utf8')
    // 滚动清理旧快照，仅保留最近 MAX_SNAPSHOTS 份
    const list = fs.readdirSync(snapshotDir)
      .map((name) => {
        const abs = path.join(snapshotDir, name)
        try { return { abs, mtimeMs: fs.statSync(abs).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (let i = MAX_SNAPSHOTS; i < list.length; i++) {
      try { fs.unlinkSync(list[i].abs) } catch { /* ignore */ }
    }
    return snapFile
  } catch {
    return ''
  }
}

/**
 * 为 AI 娘个人助理构建 5 个 Obsidian 专属工具（全库读写 + 改前自动快照 + .trash 回收站）：
 * 1. obsidian_browse：浏览目录树、近期修改笔记、#标签统计
 * 2. obsidian_search：按关键词/标题/#标签全文检索笔记
 * 3. obsidian_read：读取笔记正文、大纲、出链与反向链接（天然吃透 Obsidian 关系网）
 * 4. obsidian_edit：append 追加速记 / replace 局部修改 / create 新建 / rewrite 整篇整理去重（改前自动快照）
 * 5. obsidian_organize：move 移动归档 / rename 重命名 / trash 移入 .trash 回收站
 */
export function buildJarvisObsidianTools({ vaultPath = '', snapshotDir = '' } = {}) {
  const vaultRoot = resolveObsidianVaultPath(vaultPath)
  if (!vaultRoot) return []
  const snapRoot = snapshotDir || path.join(getDshHome(), 'obsidian-panel', 'ai-snapshots')

  const browseTool = {
    name: 'obsidian_browse',
    description:
      '浏览用户 Obsidian 笔记库结构：mode="tree" 看目录与文件、mode="recent" 看近期修改的笔记、mode="tags" 看全库 #标签统计。用户问「我 Obsidian 里有哪些笔记/目录/最近改了什么/有哪些标签」或整理前摸底时调用。',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['tree', 'recent', 'tags'],
          description: '浏览模式：tree（目录与笔记）| recent（最近修改）| tags（标签汇总），默认 recent'
        },
        folder: {
          type: 'string',
          description: '可选：限定浏览的相对子目录路径（留空表示全库）'
        },
        limit: {
          type: 'integer',
          description: '最多返回条数，默认 20，最大 50'
        }
      }
    },
    async execute(args) {
      const mode = String(args?.mode || 'recent').trim().toLowerCase()
      const folder = String(args?.folder || '').trim()
      const limit = Math.max(1, Math.min(50, Number(args?.limit) || 20))
      const { files, folders } = walkVaultMarkdown(vaultRoot, { folder })

      if (mode === 'tags') {
        const counts = new Map()
        for (const f of files.slice(0, 600)) {
          try {
            const txt = fs.readFileSync(f.abs, 'utf8')
            for (const tag of extractTags(txt)) {
              counts.set(tag, (counts.get(tag) || 0) + 1)
            }
          } catch { /* ignore */ }
        }
        const tags = Array.from(counts.entries())
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, limit)
          .map(([tag, count]) => ({ tag, count }))
        return { ok: true, mode: 'tags', totalNotes: files.length, tags }
      }

      if (mode === 'tree') {
        const sortedFiles = [...files].sort((a, b) => a.rel.localeCompare(b.rel))
        return {
          ok: true,
          mode: 'tree',
          folder: normalizeRel(folder) || '/',
          totalFolders: folders.length,
          totalNotes: files.length,
          folders: folders.sort().slice(0, limit),
          notes: sortedFiles.slice(0, limit).map((f) => ({
            path: f.rel,
            title: f.name,
            updatedTime: formatTime(f.mtimeMs)
          }))
        }
      }

      const recent = [...files]
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, limit)
        .map((f) => ({
          path: f.rel,
          title: f.name,
          updatedTime: formatTime(f.mtimeMs),
          size: f.size
        }))
      return { ok: true, mode: 'recent', totalNotes: files.length, notes: recent }
    }
  }

  const searchTool = {
    name: 'obsidian_search',
    description:
      '在用户 Obsidian 笔记库中按关键词、标题或 #标签全文检索个人计划、灵感随笔、人际备注、生活喜好、知识收藏与兴趣资料。返回匹配路径、标签和命中片段。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词或短语' },
        tag: { type: 'string', description: '可选：按标签过滤（如 #灵感 或 灵感）' },
        folder: { type: 'string', description: '可选：限定子目录' },
        limit: { type: 'integer', description: '最多返回条数，默认 10，最大 25' }
      }
    },
    async execute(args) {
      const q = String(args?.query || '').trim()
      const rawTag = String(args?.tag || '').trim()
      const tagNeedle = rawTag ? (rawTag.startsWith('#') ? rawTag.toLowerCase() : `#${rawTag.toLowerCase()}`) : ''
      const folder = String(args?.folder || '').trim()
      const limit = Math.max(1, Math.min(25, Number(args?.limit) || 10))
      if (!q && !tagNeedle) {
        return { ok: false, error: '请提供 query 或 tag' }
      }

      const tokens = q ? q.toLowerCase().split(/\s+/).filter(Boolean) : []
      const { files } = walkVaultMarkdown(vaultRoot, { folder })
      const hits = []

      for (const f of files) {
        let content = ''
        try {
          content = fs.readFileSync(f.abs, 'utf8')
        } catch {
          continue
        }
        const tags = extractTags(content)
        if (tagNeedle && !tags.some((t) => t.toLowerCase() === tagNeedle || t.toLowerCase().startsWith(`${tagNeedle}/`))) {
          continue
        }
        let score = tagNeedle ? 10 : 0
        const titleLow = f.name.toLowerCase()
        const relLow = f.rel.toLowerCase()
        const contentLow = content.toLowerCase()
        let firstIdx = -1

        if (tokens.length) {
          let matchedTokens = 0
          for (const tok of tokens) {
            let hit = false
            if (titleLow.includes(tok)) {
              score += titleLow === tok ? 40 : 18
              hit = true
            }
            if (relLow.includes(tok)) {
              score += 8
              hit = true
            }
            const idx = contentLow.indexOf(tok)
            if (idx >= 0) {
              score += 6
              hit = true
              if (firstIdx < 0 || idx < firstIdx) firstIdx = idx
            }
            if (hit) matchedTokens += 1
          }
          if (matchedTokens === 0) continue
          if (matchedTokens === tokens.length) score += 12
        }

        let snippet = ''
        if (firstIdx >= 0) {
          const start = Math.max(0, firstIdx - 60)
          const end = Math.min(content.length, firstIdx + 160)
          snippet = content.slice(start, end).replace(/\s+/g, ' ').trim()
        } else {
          snippet = content.slice(0, 180).replace(/\s+/g, ' ').trim()
        }

        hits.push({
          score,
          mtimeMs: f.mtimeMs,
          item: {
            path: f.rel,
            title: f.name,
            tags: tags.slice(0, 8),
            updatedTime: formatTime(f.mtimeMs),
            snippet
          }
        })
      }

      hits.sort((a, b) => (b.score - a.score) || (b.mtimeMs - a.mtimeMs))
      return {
        ok: true,
        query: q,
        tag: tagNeedle,
        totalMatches: hits.length,
        matches: hits.slice(0, limit).map((h) => h.item)
      }
    }
  }

  const readTool = {
    name: 'obsidian_read',
    description:
      '读取指定 Obsidian 笔记正文、标题大纲、标签、出链（[[双链]]）以及指向它的反向链接列表（backlinks）。支持传相对路径（如 个人/近期安排.md）或笔记名（如 近期安排）。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '笔记相对路径或笔记标题名' }
      },
      required: ['path']
    },
    async execute(args) {
      const target = resolveNoteTarget(vaultRoot, args?.path)
      if (!target) {
        return { ok: false, error: `未找到笔记：${String(args?.path || '')}` }
      }
      let content = ''
      try {
        content = fs.readFileSync(target.abs, 'utf8')
      } catch (err) {
        return { ok: false, error: `读取失败：${String((err && err.message) || err)}` }
      }

      const outlinks = extractOutlinks(content)
      const tags = extractTags(content)
      const headings = extractHeadings(content)

      // 轻量扫描反向链接（哪些笔记通过 [[target.name]] 指向当前笔记）
      const backlinks = []
      const targetBaseLow = target.name.toLowerCase()
      const targetRelNoExtLow = target.rel.replace(/\.md$/i, '').toLowerCase()
      const { files } = walkVaultMarkdown(vaultRoot)
      for (const f of files) {
        if (f.rel === target.rel) continue
        try {
          const txt = fs.readFileSync(f.abs, 'utf8')
          if (!txt.includes('[[')) continue
          const links = extractOutlinks(txt)
          const hit = links.some((lk) => {
            const low = lk.replace(/\.md$/i, '').toLowerCase()
            return low === targetBaseLow || low === targetRelNoExtLow
          })
          if (hit) {
            backlinks.push({ path: f.rel, title: f.name })
            if (backlinks.length >= 20) break
          }
        } catch { /* ignore */ }
      }

      const truncated = content.length > MAX_READ_CHARS
      return {
        ok: true,
        path: target.rel,
        title: target.name,
        updatedTime: formatTime(target.mtimeMs),
        headings,
        tags,
        outlinks,
        backlinks,
        truncated,
        content: truncated ? `${content.slice(0, MAX_READ_CHARS)}\n…（全文共 ${content.length} 字，已截断）` : content
      }
    }
  }

  const editTool = {
    name: 'obsidian_edit',
    description:
      '写入、修改或整理 Obsidian 笔记（支持全库，修改已有文件前自动留快照防误改）。action="append" 在末尾速记追加（文件不存在自动建）；action="replace" 精准替换一段文字（如将 - [ ] 勾成 - [x]）；action="create" 新建笔记；action="rewrite" 整篇重写（用于去重、分类整理、补 [[双链]] 与 #标签）。写/整理笔记时，提到已有的人物、项目或核心主题请顺手使用 [[双链]]。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['append', 'replace', 'create', 'rewrite'],
          description: '写入方式：append | replace | create | rewrite'
        },
        path: {
          type: 'string',
          description: '相对 Vault 的笔记路径（如 灵感随笔.md 或 个人/近期安排.md，自动补 .md）'
        },
        content: {
          type: 'string',
          description: 'append / create / rewrite 时的 Markdown 内容'
        },
        find: {
          type: 'string',
          description: '仅 action=replace 时必填：要被替换的原文本片段（需精确匹配）'
        },
        replaceWith: {
          type: 'string',
          description: '仅 action=replace 时必填：替换后的新文本（传空串可删除该段）'
        }
      },
      required: ['action', 'path']
    },
    async execute(args) {
      const action = String(args?.action || '').trim().toLowerCase()
      if (!['append', 'replace', 'create', 'rewrite'].includes(action)) {
        return { ok: false, error: `不支持的写入模式：${action}` }
      }
      const rawRel = ensureMdRel(args?.path)
      const resolved = resolveInsideVault(vaultRoot, rawRel)
      if (!resolved) {
        return { ok: false, error: '非法笔记路径（不得越出 Obsidian Vault 目录）' }
      }
      if (isProtectedRel(resolved.rel)) {
        return { ok: false, error: 'DSH 记忆 目录为只读镜像，请勿通过 Obsidian 工具直接改写' }
      }

      const exists = isFile(resolved.abs)
      let snapshot = ''

      if (action === 'create') {
        if (exists) {
          return { ok: false, error: `笔记已存在：${resolved.rel}（如需追加请用 append，整篇整理请用 rewrite）` }
        }
        const content = String(args?.content ?? '')
        fs.mkdirSync(path.dirname(resolved.abs), { recursive: true })
        fs.writeFileSync(resolved.abs, content, 'utf8')
        return { ok: true, action, path: resolved.rel, bytes: Buffer.byteLength(content, 'utf8') }
      }

      if (action === 'append') {
        const addition = String(args?.content ?? '').trim()
        if (!addition) return { ok: false, error: 'append 缺少 content 内容' }
        let nextContent = addition + '\n'
        if (exists) {
          const prev = fs.readFileSync(resolved.abs, 'utf8')
          snapshot = savePreEditSnapshot(snapRoot, resolved.rel, prev)
          const sep = prev.length === 0 ? '' : prev.endsWith('\n\n') ? '' : prev.endsWith('\n') ? '\n' : '\n\n'
          nextContent = `${prev}${sep}${addition}\n`
        } else {
          fs.mkdirSync(path.dirname(resolved.abs), { recursive: true })
        }
        fs.writeFileSync(resolved.abs, nextContent, 'utf8')
        return {
          ok: true,
          action,
          path: resolved.rel,
          created: !exists,
          snapshotSaved: Boolean(snapshot),
          bytes: Buffer.byteLength(nextContent, 'utf8')
        }
      }

      if (action === 'replace') {
        if (!exists) return { ok: false, error: `笔记不存在：${resolved.rel}` }
        const findStr = String(args?.find ?? '')
        if (!findStr) return { ok: false, error: 'replace 缺少 find 原文本' }
        const repStr = String(args?.replaceWith ?? '')
        const prev = fs.readFileSync(resolved.abs, 'utf8')
        if (!prev.includes(findStr)) {
          return { ok: false, error: `未在 ${resolved.rel} 中找到待替换文本，请先 obsidian_read 确认原文` }
        }
        snapshot = savePreEditSnapshot(snapRoot, resolved.rel, prev)
        const nextContent = prev.replace(findStr, repStr)
        fs.writeFileSync(resolved.abs, nextContent, 'utf8')
        return {
          ok: true,
          action,
          path: resolved.rel,
          snapshotSaved: Boolean(snapshot),
          bytes: Buffer.byteLength(nextContent, 'utf8')
        }
      }

      // action === 'rewrite'
      const content = String(args?.content ?? '')
      if (!content.trim()) return { ok: false, error: 'rewrite 内容不能为空（如需删除请用 obsidian_organize action=trash）' }
      if (exists) {
        const prev = fs.readFileSync(resolved.abs, 'utf8')
        snapshot = savePreEditSnapshot(snapRoot, resolved.rel, prev)
      } else {
        fs.mkdirSync(path.dirname(resolved.abs), { recursive: true })
      }
      fs.writeFileSync(resolved.abs, content, 'utf8')
      return {
        ok: true,
        action,
        path: resolved.rel,
        created: !exists,
        snapshotSaved: Boolean(snapshot),
        bytes: Buffer.byteLength(content, 'utf8')
      }
    }
  }

  const organizeTool = {
    name: 'obsidian_organize',
    description:
      '整理 Obsidian 笔记文件位置与生命周期：action="move" 移动到目标目录、action="rename" 同目录重命名、action="trash" 移入 .trash 回收站（可随时手动还原，不永久销毁）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['move', 'rename', 'trash'],
          description: '整理动作：move | rename | trash'
        },
        path: { type: 'string', description: '原笔记相对路径或标题名' },
        targetFolder: { type: 'string', description: '仅 action=move 时使用：目标相对目录（空串表示移回根目录）' },
        newName: { type: 'string', description: '仅 action=rename 时必填：新文件名（自动补 .md）' }
      },
      required: ['action', 'path']
    },
    async execute(args) {
      const action = String(args?.action || '').trim().toLowerCase()
      if (!['move', 'rename', 'trash'].includes(action)) {
        return { ok: false, error: `不支持的整理动作：${action}` }
      }
      const target = resolveNoteTarget(vaultRoot, args?.path)
      if (!target) return { ok: false, error: `未找到笔记：${String(args?.path || '')}` }
      if (isProtectedRel(target.rel)) {
        return { ok: false, error: 'DSH 记忆 目录为只读镜像，不允许移动或删除' }
      }

      if (action === 'trash') {
        const trashDir = path.join(vaultRoot, '.trash')
        fs.mkdirSync(trashDir, { recursive: true })
        const base = path.basename(target.abs, '.md')
        const stamp = Date.now()
        const destAbs = path.join(trashDir, `${base}-${stamp}.md`)
        fs.renameSync(target.abs, destAbs)
        return { ok: true, action, from: target.rel, trashedTo: `.trash/${path.basename(destAbs)}` }
      }

      if (action === 'rename') {
        const cleanNew = cleanFileSegment(args?.newName)
        if (!cleanNew) return { ok: false, error: '请提供合法的新文件名 newName' }
        const mdName = /\.md$/i.test(cleanNew) ? cleanNew : `${cleanNew}.md`
        const dirRel = path.posix.dirname(target.rel)
        const nextRel = dirRel && dirRel !== '.' ? `${dirRel}/${mdName}` : mdName
        const nextResolved = resolveInsideVault(vaultRoot, nextRel)
        if (!nextResolved || isProtectedRel(nextResolved.rel)) {
          return { ok: false, error: '非法目标文件名' }
        }
        if (isFile(nextResolved.abs) && nextResolved.abs.toLowerCase() !== target.abs.toLowerCase()) {
          return { ok: false, error: `目标笔记已存在：${nextResolved.rel}` }
        }
        fs.renameSync(target.abs, nextResolved.abs)
        return { ok: true, action, from: target.rel, to: nextResolved.rel }
      }

      // action === 'move'
      const folderRel = normalizeRel(args?.targetFolder)
      const fileName = path.basename(target.abs)
      const nextRel = folderRel ? `${folderRel}/${fileName}` : fileName
      const nextResolved = resolveInsideVault(vaultRoot, nextRel)
      if (!nextResolved || isProtectedRel(nextResolved.rel)) {
        return { ok: false, error: '非法目标目录' }
      }
      if (isFile(nextResolved.abs) && nextResolved.abs.toLowerCase() !== target.abs.toLowerCase()) {
        return { ok: false, error: `目标目录已存在同名笔记：${nextResolved.rel}` }
      }
      fs.mkdirSync(path.dirname(nextResolved.abs), { recursive: true })
      fs.renameSync(target.abs, nextResolved.abs)
      return { ok: true, action, from: target.rel, to: nextResolved.rel }
    }
  }

  return [browseTool, searchTool, readTool, editTool, organizeTool]
}
