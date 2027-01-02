import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { buildWorkspaceProfiles, getIngressModel } from './attribution.js'
import { buildJarvisCockpitTools, parseScheduleAtValue } from './cockpit-tools.js'
import { listProjects } from './identity.js'
import {
  buildJarvisFinanceTools,
  checkPhoneReadyForFinance,
  deleteTransaction,
  exportFinanceMonthToObsidian,
  insertTransaction,
  openFinanceDb,
  parseAlipayAssetsOcr,
  parseAlipayBillsXml,
  parseNotificationWebhookText,
  parseOfficialBillCsv,
  parseWechatPayMessage,
  parseWechatWalletOcr,
  queryFinanceSummary,
  setAccountBalance,
  syncAllFinanceSources,
  syncWalletBalancesViaAdb
} from './finance-tools.js'
import { extractJsonObject } from './llm-probe.js'
import {
  buildJarvisMailTools,
  decodeMimeWords,
  executeSendEmail,
  maskMailConfig,
  parseMimeMessage,
  readMailConfig,
  testMailConnection,
  upsertMailAccount
} from './mail-tools.js'
import { buildJarvisObsidianTools, resolveObsidianVaultPath } from './obsidian-tools.js'
import { buildJarvisPhoneTools, checkPaymentSafetyGuard, parseUiHierarchyXml } from './phone-tools.js'
import { buildJarvisWebReachTools } from './web-reach-tools.js'
import {
  buildJarvisBiliSocialTools,
  checkBiliAccountStatus,
  fetchBiliFeed,
  maskBiliSocialConfig,
  readBiliSocialConfig,
  resetBiliUsage,
  saveBiliSocialConfig
} from './bili-social-tools.js'
import {
  buildJarvisLifeHistoryTools,
  deleteMusicPlay,
  deleteTakeoutOrder,
  extractMusicPlayFromToolOutcome,
  openLifeHistoryDb,
  queryMusicHistory,
  queryTakeoutHistory,
  recordMusicPlay,
  recordTakeoutOrder,
  syncMusicRecentFromPlayerState
} from './life-history-tools.js'
import { executePcWechatSend, normalizeWechatTitle, verifyWechatHeaderMatch } from './wechat-sender.js'

export {
  buildJarvisCockpitTools,
  buildJarvisFinanceTools,
  buildJarvisLifeHistoryTools,
  buildJarvisMailTools,
  buildJarvisObsidianTools,
  buildJarvisPhoneTools,
  checkPaymentSafetyGuard,
  checkPhoneReadyForFinance,
  decodeMimeWords,
  deleteMusicPlay,
  deleteTakeoutOrder,
  deleteTransaction,
  executePcWechatSend,
  executeSendEmail,
  exportFinanceMonthToObsidian,
  extractMusicPlayFromToolOutcome,
  insertTransaction,
  maskMailConfig,
  normalizeWechatTitle,
  openFinanceDb,
  openLifeHistoryDb,
  parseAlipayAssetsOcr,
  parseAlipayBillsXml,
  parseMimeMessage,
  parseNotificationWebhookText,
  parseOfficialBillCsv,
  parseScheduleAtValue,
  parseUiHierarchyXml,
  parseWechatPayMessage,
  parseWechatWalletOcr,
  queryFinanceSummary,
  queryMusicHistory,
  queryTakeoutHistory,
  readMailConfig,
  recordMusicPlay,
  recordTakeoutOrder,
  resolveObsidianVaultPath,
  setAccountBalance,
  syncAllFinanceSources,
  syncMusicRecentFromPlayerState,
  syncWalletBalancesViaAdb,
  testMailConnection,
  upsertMailAccount,
  verifyWechatHeaderMatch
}

const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_TOKENS = 2000
const MAX_HISTORY_TURNS = 16
const MAX_MESSAGE_CHARS = 4000
const MAX_TOOL_ROUNDS = 4
const MAX_TOTAL_TOOL_CALLS = 8
const MAX_SAME_TOOL_CALLS = 3
const MAX_PHONE_TOOL_ROUNDS = 12
const MAX_PHONE_TOTAL_CALLS = 14
const MAX_PHONE_SAME_TOOL_CALLS = 12
const TOOL_EXEC_TIMEOUT_MS = 38_000
const MAX_TOOL_RESULT_CHARS = 8000
const MAX_TOOL_DESC_CHARS = 1200
const VIDEO_ASSISTANT_TOOLS_KEY = Symbol.for('dsh.videoAssistantTools')
const MUSIC_ASSISTANT_TOOLS_KEY = Symbol.for('dsh.musicAssistantTools')
const PILOT_PERSONA_BRIDGE_KEY = Symbol.for('dsh.starshipPilotPersona')

/**
 * 仅限绑定独立 Agent 会话/沙箱生命周期、或会绕过确认卡直接建卡/改写工作区的内部工具，禁止在中枢对话中挂载：
 * - run_code / cua_run_code：PTC 沙箱入口（单条描述 3000+ 字且强依赖 agent sandbox host）
 * - dsh_ntr__acp_tool_call：ACP 代理转发占位工具
 * - hub_create_task / hub_create_workspace：禁止模型绕过派单确认卡私自建卡或建工作区
 * - working_directory / load_workspace_dependencies / dtodo / skill_manage / ask_user*：强依赖会话态
 */
export const EXCLUDED_CHAT_TOOLS = new Set([
  'run_code',
  'cua_run_code',
  'dsh_ntr__acp_tool_call',
  'hub_create_task',
  'hub_create_workspace',
  'working_directory',
  'load_workspace_dependencies',
  'dtodo',
  'skill_manage',
  'ask_user',
  'ask_user_question'
])

/**
 * 中枢对话（无会话态轻助手）的精选白名单：
 * 仅保留中枢只读查询、记忆/历史/纪要、影音直连及轻量联网/桌面控制，
 * 彻底剔除 dsh-r / univer-office / 文件写入 / 终端执行等重型会话工具（这些工具统一走派单落卡由工作区 Agent 使用），
 * 大幅压缩每轮工具 schema token、降低首字延迟并避免越权建卡或空转。
 */
export const ALLOWED_CHAT_TOOLS = new Set([
  'hub_match_workspace',
  'hub_recent_tasks',
  'hub_recent_requirements',
  'cockpit_overview',
  'cockpit_task_detail',
  'cockpit_pending_inbox',
  'cockpit_workspace_sessions',
  'cockpit_task_action',
  'obsidian_browse',
  'obsidian_search',
  'obsidian_read',
  'obsidian_edit',
  'obsidian_organize',
  'phone_status',
  'phone_inspect',
  'phone_action',
  'mail_list',
  'mail_search',
  'mail_read',
  'finance_record',
  'finance_summary',
  'finance_account',
  'finance_sync',
  'music_history',
  'takeout_history',
  'memory',
  'memory_suggest',
  'memory_review_status',
  'de_transcript',
  'meeting_notes_history',
  'meeting_notes_read',
  'wechat_recent_messages',
  'wechat_unread_summary',
  'wechat_find_contact',
  'wecom_recent_messages',
  'dsh_music',
  'video_status',
  'video_search',
  'video_play',
  'video_control',
  'video_content',
  'web_search',
  'web_fetch',
  'fetch_url',
  'reach_search',
  'reach_read',
  'bili_feed',
  'bili_comments',
  'bili_post_comment',
  'bili_post_dynamic',
  'bili_interact'
])

export function isAllowedChatTool(name) {
  const n = String(name || '').trim()
  if (!n || EXCLUDED_CHAT_TOOLS.has(n)) return false
  if (ALLOWED_CHAT_TOOLS.has(n)) return true
  if (n.startsWith('cua_') || n.startsWith('video_') || n.startsWith('wallpaper_') || n.startsWith('notify_')) return true
  return false
}

function serviceOf(ctx, name) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    } catch {
      /* ignore */
    }
  }
  try {
    const value = ctx[name]
    return value === undefined || value === null ? undefined : value
  } catch {
    return undefined
  }
}

export function resolveJarvisRoute(db, ctx, override = null) {
  const ovProvider = String(override?.provider || '').trim()
  const ovModel = String(override?.model || '').trim()
  const ovEffort = String(override?.effort || '').trim()
  if (ovProvider && ovModel) {
    return { provider: ovProvider, model: ovModel, effort: ovEffort, source: 'request' }
  }
  const saved = db ? getIngressModel(db) : null
  if (saved && saved.provider && saved.model) {
    return {
      provider: saved.provider,
      model: saved.model,
      effort: ovEffort || saved.effort || '',
      source: 'ingress_model'
    }
  }
  const defaults = serviceOf(ctx, 'agentDefaultModel')
  let selection
  try {
    selection = typeof defaults?.currentSelection === 'function' ? defaults.currentSelection() : undefined
  } catch {
    selection = undefined
  }
  return {
    provider: selection?.provider || process.env.DSH_HUB_LLM_PROVIDER || '',
    model: selection?.model || process.env.DSH_HUB_LLM_MODEL || '',
    effort: ovEffort || '',
    source: selection ? 'agentDefaultModel' : 'env'
  }
}

export function stripLeakedToolMarkup(rawText) {
  let s = String(rawText || '')
  // 清除 DeepSeek DSML 原始工具调用块（兼容全角 ｜、半角 | 与带空格变体，以及未闭合残留）
  s = s.replace(/<\s*[｜|]+\s*DSML\s*[｜|]+\s*calls\s*>[\s\S]*?(?:<\/\s*[｜|]+\s*DSML\s*[｜|]+\s*calls\s*>|$)/gi, '')
  s = s.replace(/<\s*[｜|]+\s*DSML\s*[｜|]+\s*function_calls\s*>[\s\S]*?(?:<\/\s*[｜|]+\s*DSML\s*[｜|]+\s*function_calls\s*>|$)/gi, '')
  s = s.replace(/<\/?\s*[｜|]+\s*DSML\s*[｜|]+[^>]*>/gi, '')
  // 清除常见 XML 风格泄露的工具调用标签
  s = s.replace(/<\s*(?:function_calls|tool_call|invoke)\b[^>]*>[\s\S]*?(?:<\/\s*(?:function_calls|tool_call|invoke)\s*>|$)/gi, '')
  return s.trim()
}

export function stripMarkdownForSpeech(text, maxChars = 160) {
  let s = stripLeakedToolMarkup(text)
  s = s.replace(/```[\s\S]*?```/g, '（代码块省略）')
  s = s.replace(/`([^`]+)`/g, '$1')
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  s = s.replace(/^#{1,6}\s+/gm, '')
  s = s.replace(/^\s*[-*+•]\s+/gm, '')
  s = s.replace(/^\s*\d+\.\s+/gm, '')
  s = s.replace(/[*_~>]/g, '')
  s = s.replace(/\s+/g, ' ').trim()
  if (s.length > maxChars) s = s.slice(0, maxChars).replace(/[，,、；;：:\s]+$/, '') + '。'
  return s
}

function buildLightweightWorkspaces(db, inputWorkspaces = []) {
  const byWsId = new Map()
  if (db) {
    try {
      for (const p of listProjects(db)) {
        if (!p || p.state !== 'active') continue
        const wsId = String(p.workspaceId || '').trim()
        if (!wsId) continue
        byWsId.set(wsId, {
          workspaceId: wsId,
          projectId: String(p.id || p.projectId || ''),
          title: String(p.title || path.basename(p.rootPath || '') || wsId).trim(),
          folder: p.rootPath ? path.basename(p.rootPath) : '',
          rootPath: String(p.rootPath || '').trim()
        })
      }
    } catch { /* ignore */ }
  }
  if (Array.isArray(inputWorkspaces)) {
    for (const w of inputWorkspaces) {
      if (!w) continue
      const wsId = String(w.workspaceId || w.id || '').trim()
      if (!wsId) continue
      const prev = byWsId.get(wsId)
      const title = String(w.title || w.name || prev?.title || wsId).trim()
      byWsId.set(wsId, {
        workspaceId: wsId,
        projectId: String(w.projectId || prev?.projectId || ''),
        title,
        folder: String(w.folder || prev?.folder || ''),
        rootPath: String(w.rootPath || w.path || prev?.rootPath || '').trim()
      })
    }
  }
  return Array.from(byWsId.values())
}

function resolveActiveWorkspaceSummary(workspaces, activeWorkspaceId) {
  const targetId = String(activeWorkspaceId || '').trim()
  if (!targetId || !Array.isArray(workspaces) || !workspaces.length) return null
  const hit = workspaces.find((w) => w && (w.workspaceId === targetId || w.projectId === targetId))
  if (!hit) return null
  return {
    workspaceId: hit.workspaceId,
    title: hit.title || hit.folder || hit.workspaceId,
    ...(hit.folder ? { folder: hit.folder } : {})
  }
}

function buildCompactWorkspaceIndex(db, workspaces, maxItems = 36) {
  if (!Array.isArray(workspaces) || !workspaces.length) return []
  const aliasByWs = new Map()
  const lastExecByWs = new Map()
  if (db) {
    try {
      const rows = db.prepare('SELECT workspace_id, alias FROM workspace_aliases').all()
      for (const r of rows) {
        const wsId = String(r?.workspace_id || '').trim()
        const al = String(r?.alias || '').trim()
        if (!wsId || !al) continue
        if (!aliasByWs.has(wsId)) aliasByWs.set(wsId, [])
        const arr = aliasByWs.get(wsId)
        if (arr.length < 4 && !arr.includes(al)) arr.push(al)
      }
    } catch { /* minimal test db */ }
    try {
      const execRows = db.prepare(`
        SELECT t.workspace_id, p.workspace_id AS project_ws_id, t.card_meta
        FROM tasks t
        LEFT JOIN projects p ON p.project_id = t.project_id
        WHERE COALESCE(t.deleted_at, 0) = 0
          AND t.card_meta IS NOT NULL AND t.card_meta <> '' AND t.card_meta <> '{}'
        ORDER BY t.updated_at DESC
        LIMIT 240
      `).all()
      for (const r of execRows) {
        const wsId = String(r?.workspace_id || r?.project_ws_id || '').trim()
        if (!wsId || lastExecByWs.has(wsId)) continue
        try {
          const meta = JSON.parse(r.card_meta)
          if (!meta || typeof meta !== 'object') continue
          if (meta.mode === 'acp' || meta.acpAgent) {
            const ex = { mode: 'acp', acpAgent: String(meta.acpAgent || '').trim() }
            if (meta.acpModel) ex.acpModel = String(meta.acpModel).trim()
            if (meta.acpEffort) ex.acpEffort = String(meta.acpEffort).trim()
            if (ex.acpAgent) lastExecByWs.set(wsId, ex)
          } else if (meta.modelProvider || meta.modelId) {
            const ex = { mode: 'native' }
            if (meta.modelProvider) ex.modelProvider = String(meta.modelProvider).trim()
            if (meta.modelId) ex.modelId = String(meta.modelId).trim()
            if (meta.modelEffort) ex.modelEffort = String(meta.modelEffort).trim()
            lastExecByWs.set(wsId, ex)
          }
        } catch { /* ignore */ }
      }
    } catch { /* minimal test db */ }
  }
  return workspaces.slice(0, maxItems).map((w) => {
    const item = {
      id: w.workspaceId,
      title: String(w.title || w.folder || w.workspaceId).trim()
    }
    const aliases = aliasByWs.get(w.workspaceId)
    if (aliases && aliases.length) item.aliases = aliases
    const lastExec = lastExecByWs.get(w.workspaceId)
    if (lastExec) item.lastExec = lastExec
    return item
  })
}

function queryRichWorkspaceMatches({ db = null, workspaces = [], query = '', memoriesRoot = '', limit = 12 } = {}) {
  const q = String(query || '').trim()
  const maxItems = Math.max(1, Math.min(30, Number(limit) || 12))
  const byWsId = new Map()
  let recentPlacements = []

  if (db) {
    /* 按需复用归口引擎 buildWorkspaceProfiles：
     * 只有模型判断需要找工作区/派活时才执行，避免闲聊/影音/问答每轮都扫描与注入大量工作区上下文。 */
    try {
      const profiles = buildWorkspaceProfiles(db, { text: q, memoriesRoot: String(memoriesRoot || '') })
      if (profiles && Array.isArray(profiles.workspaces)) {
        for (const pw of profiles.workspaces) {
          const wsId = String((pw && pw.workspaceId) || '').trim()
          if (!wsId) continue
          const entry = {
            workspaceId: wsId,
            projectId: String(pw.projectId || ''),
            title: String(pw.title || pw.folder || wsId).trim(),
            folder: String(pw.folder || ''),
            ...(pw.identity ? { identity: String(pw.identity).trim().slice(0, 140) } : {})
          }
          if (Array.isArray(pw.aliases) && pw.aliases.length) entry.aliases = pw.aliases.slice(0, 6)
          if (Array.isArray(pw.skills) && pw.skills.length) entry.skills = pw.skills.slice(0, 6)
          if (Array.isArray(pw.boundSources) && pw.boundSources.length) entry.boundSources = pw.boundSources.slice(0, 6)
          if (pw.memory) entry.memory = String(pw.memory).trim().slice(0, 280)
          if (Array.isArray(pw.recent) && pw.recent.length) entry.recent = pw.recent.slice(0, 3)
          if (Array.isArray(pw.historicalTopics) && pw.historicalTopics.length) entry.historicalTopics = pw.historicalTopics.slice(0, 3)
          byWsId.set(wsId, entry)
        }
      }
      if (profiles && Array.isArray(profiles.placements)) {
        const wsByProj = new Map()
        for (const p of (profiles.active || [])) {
          if (p && p.projectId && p.workspaceId) wsByProj.set(p.projectId, { workspaceId: p.workspaceId, title: p.title || '' })
        }
        recentPlacements = profiles.placements.slice(0, 6).map((pl) => {
          const hit = wsByProj.get(pl.projectId)
          return {
            text: String(pl.text || '').slice(0, 80),
            workspaceId: String(pl.workspaceId || (hit && hit.workspaceId) || ''),
            projectTitle: String(pl.workspace || pl.projectTitle || (hit && hit.title) || '')
          }
        }).filter((x) => x.text && (x.workspaceId || x.projectTitle))
      }
    } catch { /* 精简测试库缺表时优雅回落 */ }
  }

  // 合并前端传入的工作区（并按 query 简单过滤补充）
  const qTokens = q ? q.toLowerCase().split(/\s+/).filter(Boolean) : []
  const extraMatches = []
  for (const w of (Array.isArray(workspaces) ? workspaces : [])) {
    if (!w || !w.workspaceId) continue
    if (byWsId.has(w.workspaceId)) {
      const prev = byWsId.get(w.workspaceId)
      if (!prev.title && w.title) prev.title = w.title
      continue
    }
    const hay = `${w.title || ''} ${w.folder || ''} ${w.workspaceId}`.toLowerCase()
    const score = qTokens.length
      ? qTokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0)
      : 0
    if (!qTokens.length || score > 0) {
      extraMatches.push({
        score,
        entry: {
          workspaceId: w.workspaceId,
          projectId: String(w.projectId || ''),
          title: String(w.title || w.folder || w.workspaceId).trim(),
          folder: String(w.folder || '')
        }
      })
    }
  }
  extraMatches.sort((a, b) => b.score - a.score)
  for (const item of extraMatches) {
    if (byWsId.size >= maxItems) break
    byWsId.set(item.entry.workspaceId, item.entry)
  }

  return {
    matches: Array.from(byWsId.values()).slice(0, maxItems),
    recentPlacements
  }
}

export function buildHubMatchWorkspaceTool({ db = null, workspaces = [], memoriesRoot = '', activeWorkspace = null } = {}) {
  return {
    name: 'hub_match_workspace',
    description: [
      '按需求描述或关键词检索匹配的目标工作区与完整归口画像（含工作区别名 aliases、职责 identity、绑定技能 skills、微信来源绑定 boundSources、KEY 关键记忆摘要、近期活跃任务、归档话题以及历史落卡偏好 recentPlacements）。',
      '仅在需要派活给 Agent 或需要确认某个项目归属哪个工作区时按需调用；日常闲聊、通用问答、听歌、看视频等场景不要调用。'
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '需求关键词、项目名称或完整需求描述；留空则返回常用/活跃工作区列表'
        },
        limit: {
          type: 'integer',
          description: '返回候选工作区数量上限，默认 12，最大 30'
        }
      }
    },
    async execute(args) {
      const q = String((args && args.query) || '').trim()
      const limit = Number(args && args.limit) || 12
      const res = queryRichWorkspaceMatches({ db, workspaces, query: q, memoriesRoot, limit })
      return {
        ok: true,
        query: q,
        activeWorkspace: activeWorkspace || null,
        totalWorkspaces: Array.isArray(workspaces) ? workspaces.length : res.matches.length,
        matches: res.matches,
        recentPlacements: res.recentPlacements
      }
    }
  }
}

function resolveActiveCwd(workspaces, activeWorkspaceId) {
  const targetId = String(activeWorkspaceId || '').trim()
  if (targetId) {
    const hit = workspaces.find((w) => w.workspaceId === targetId || w.projectId === targetId)
    if (hit && hit.rootPath) return hit.rootPath
  }
  const firstWithPath = workspaces.find((w) => w && w.rootPath)
  if (firstWithPath) return firstWithPath.rootPath
  return process.cwd()
}

function sanitizeJsonParameters(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} }
  }
  try {
    const cloned = JSON.parse(JSON.stringify(raw))
    if (!cloned || typeof cloned !== 'object' || Array.isArray(cloned)) {
      return { type: 'object', properties: {} }
    }
    if (!cloned.type) cloned.type = 'object'
    if (cloned.type === 'object' && (!cloned.properties || typeof cloned.properties !== 'object')) {
      cloned.properties = {}
    }
    return cloned
  } catch {
    return { type: 'object', properties: {} }
  }
}

export function collectChatTools(ctx, toolsOverride = null, extraTools = [], disabledTools = null) {
  const rawList = []
  const pushMany = (items) => {
    if (!items) return
    if (Array.isArray(items)) {
      for (const item of items) if (item && typeof item === 'object') rawList.push(item)
      return
    }
    if (typeof items[Symbol.iterator] === 'function') {
      try {
        for (const item of items) if (item && typeof item === 'object') rawList.push(item)
      } catch { /* ignore */ }
    }
  }

  if (Array.isArray(extraTools) && extraTools.length) {
    pushMany(extraTools)
  }

  // 优先合并直连视频助手 / 音乐助手服务（dsh-bili-player / dsh-music 提供）：
  // 同时兼容 ctx.provide 与 globalThis[Symbol.for(...)]，避免 Cordis 跨插件未声明 inject 时读不到或抛错；
  // 中枢对话始终直连 video_* 与 dsh_music，不受各自插件工具开关或 ctx.tools 裁剪影响。
  const videoSvc = serviceOf(ctx, 'videoAssistantTools') || (ctx ? globalThis[VIDEO_ASSISTANT_TOOLS_KEY] : null)
  const videoDirect = Boolean(videoSvc && typeof videoSvc.getTools === 'function')
  if (videoDirect) {
    try { pushMany(videoSvc.getTools()) } catch { /* ignore */ }
  }
  const musicSvc = serviceOf(ctx, 'musicAssistantTools') || (ctx ? globalThis[MUSIC_ASSISTANT_TOOLS_KEY] : null)
  const musicDirect = Boolean(musicSvc && typeof musicSvc.getTools === 'function')
  if (musicDirect) {
    try { pushMany(musicSvc.getTools()) } catch { /* ignore */ }
  }

  if (Array.isArray(toolsOverride)) {
    pushMany(toolsOverride)
  } else {
    const toolsSvc = toolsOverride || serviceOf(ctx, 'tools')
    if (toolsSvc && (typeof toolsSvc === 'object' || typeof toolsSvc === 'function')) {
      // 优先读 registrations.getAll()：即使全局 root 是 PTC（仅暴露 run_code），也能拿到全部已注册的具体工具
      if (toolsSvc.registrations && typeof toolsSvc.registrations.getAll === 'function') {
        try { pushMany(toolsSvc.registrations.getAll()) } catch { /* ignore */ }
      }
      if (typeof toolsSvc.getAll === 'function') {
        try { pushMany(toolsSvc.getAll()) } catch { /* ignore */ }
      }
      if (typeof toolsSvc.list === 'function') {
        try { pushMany(toolsSvc.list()) } catch { /* ignore */ }
      }
    }
  }

  const isExplicitOverride = Array.isArray(toolsOverride)
  const disabledSet = new Set(
    (Array.isArray(disabledTools) ? disabledTools : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
  )
  const byName = new Map()
  const syntheticScope = { id: 'jarvis-chat', session: { id: 'jarvis-chat', header: { cwd: process.cwd() } } }
  for (const def of rawList) {
    const name = String(def?.name || '').trim()
    if (!name || byName.has(name) || EXCLUDED_CHAT_TOOLS.has(name) || disabledSet.has(name)) continue
    if (!isExplicitOverride && !isAllowedChatTool(name)) continue
    if (typeof def.execute !== 'function') continue
    if (typeof def.when === 'function') {
      let allowed = false
      try { allowed = Boolean(def.when(syntheticScope)) } catch { allowed = false }
      if (!allowed) continue
    }
    const rawDesc = String(def.description || '').trim()
    const description = rawDesc.length > MAX_TOOL_DESC_CHARS
      ? rawDesc.slice(0, MAX_TOOL_DESC_CHARS) + '…'
      : (rawDesc || `调用 DSH 工具 ${name}`)
    byName.set(name, {
      name,
      definition: def,
      schema: {
        name,
        description,
        parameters: sanitizeJsonParameters(def.parameters)
      }
    })
  }

  const entries = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
  return {
    entries,
    byName,
    schemas: entries.map((e) => e.schema),
    names: entries.map((e) => e.name),
    videoDirect,
    musicDirect
  }
}

function clipToolText(text, maxChars = MAX_TOOL_RESULT_CHARS) {
  const s = String(text ?? '')
  if (s.length <= maxChars) return s
  return s.slice(0, maxChars) + `\n…（已截断，共 ${s.length} 字符）`
}

function renderToolResultBlocks(def, args, value) {
  let blocks = null
  if (def && def.output && typeof def.output.render === 'function') {
    try {
      const rendered = def.output.render(args, value)
      if (Array.isArray(rendered) && rendered.length) blocks = rendered
    } catch { /* fallback to JSON */ }
  }
  if (!blocks) {
    const text = typeof value === 'string'
      ? value
      : (() => {
          try { return JSON.stringify(value ?? { ok: true }, null, 2) } catch { return String(value) }
        })()
    blocks = [{ type: 'text', text }]
  }
  const normalized = []
  let totalChars = 0
  let imageCount = 0
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'image' || b.type === 'image_url') {
      // 保留 CUA 截屏 / 局部放大返回的图像块（单次工具调用最多保留 2 张图），供多模态模型直接看屏操作
      if (imageCount < 2) {
        normalized.push(b)
        imageCount += 1
      }
      continue
    }
    if (b.type === 'text') {
      const remain = Math.max(0, MAX_TOOL_RESULT_CHARS - totalChars)
      if (remain <= 0) break
      const t = clipToolText(b.text ?? '', remain)
      totalChars += t.length
      normalized.push({ type: 'text', text: t })
    } else if (typeof b.text === 'string') {
      const remain = Math.max(0, MAX_TOOL_RESULT_CHARS - totalChars)
      if (remain <= 0) break
      const t = clipToolText(b.text, remain)
      totalChars += t.length
      normalized.push({ type: 'text', text: t })
    }
  }
  return normalized.length ? normalized : [{ type: 'text', text: '（工具执行完成，无文本输出）' }]
}

async function executeChatToolCall(entry, callBlock, { signal, activeCwd, lifeHistoryDbPath = undefined }) {
  const startedAt = Date.now()
  const callId = String(callBlock.id || `call-${randomUUID()}`)
  const name = String(callBlock.name || entry?.name || '')
  if (!entry || !entry.definition || typeof entry.definition.execute !== 'function') {
    return {
      name,
      callId,
      ok: false,
      elapsedMs: 0,
      message: {
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: `未找到可用的聊天工具：${name}` }],
        isError: true
      }
    }
  }

  let parsedArgs = {}
  const rawArgs = callBlock.arguments
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim()
    if (trimmed) {
      try {
        parsedArgs = JSON.parse(trimmed)
      } catch (err) {
        return {
          name,
          callId,
          ok: false,
          elapsedMs: Date.now() - startedAt,
          message: {
            id: globalThis.crypto?.randomUUID?.() || randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: `工具参数不是合法 JSON：${String((err && err.message) || err)}` }],
            isError: true
          }
        }
      }
    }
  } else if (rawArgs && typeof rawArgs === 'object') {
    parsedArgs = rawArgs
  }

  const localCtrl = new AbortController()
  const toolSignal = signal ? AbortSignal.any([signal, localCtrl.signal]) : localCtrl.signal
  const timer = setTimeout(() => {
    try { localCtrl.abort(new Error(`TOOL_TIMEOUT:${name}`)) } catch { localCtrl.abort() }
  }, TOOL_EXEC_TIMEOUT_MS)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const execCtx = {
      callId,
      name,
      arguments: parsedArgs,
      signal: toolSignal,
      bypassVideoToolSettings: true,
      agent: {
        id: 'jarvis-chat',
        cwd: activeCwd,
        session: {
          id: 'jarvis-chat',
          cwd: activeCwd,
          header: { cwd: activeCwd }
        }
      }
    }
    const rawValue = await entry.definition.execute(parsedArgs, execCtx)
    const isErrObj = Boolean(rawValue && typeof rawValue === 'object' && rawValue.isError === true)
    if (!isErrObj && name === 'dsh_music' && lifeHistoryDbPath !== false) {
      try {
        const musicPlay = extractMusicPlayFromToolOutcome(parsedArgs, rawValue)
        if (musicPlay) {
          const lhDb = openLifeHistoryDb(lifeHistoryDbPath || '')
          try {
            recordMusicPlay(lhDb, musicPlay)
          } finally {
            try { lhDb.close() } catch { /* ignore */ }
          }
        }
      } catch { /* 静默忽略历史落盘异常，绝不阻塞播歌 */ }
    }
    const content = renderToolResultBlocks(entry.definition, parsedArgs, rawValue)
    return {
      name,
      callId,
      ok: !isErrObj,
      elapsedMs: Date.now() - startedAt,
      message: {
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content,
        isError: isErrObj
      }
    }
  } catch (err) {
    const errMsg = String((err && err.message) || err || '未知错误')
    return {
      name,
      callId,
      ok: false,
      elapsedMs: Date.now() - startedAt,
      message: {
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        content: [{ type: 'text', text: clipToolText(`工具 ${name} 执行失败：${errMsg}`, 2000) }],
        isError: true
      }
    }
  } finally {
    clearTimeout(timer)
  }
}

async function consumeStreamTurn(stream) {
  const partials = new Map()
  const order = []
  let finish = null
  let replayState = undefined
  let fallbackIndex = 0

  const ensure = (index, blockType) => {
    const key = index === undefined || index === null ? 0 : index
    let p = partials.get(key)
    if (!p) {
      p = { blockType, text: '', toolCallId: '', toolCallName: '', toolCallArguments: '', block: null }
      partials.set(key, p)
      order.push(key)
    }
    return p
  }

  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'block-start') {
      ensure(chunk.index, chunk.blockType || 'text')
    } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      const p = ensure(chunk.index, 'text')
      if (!p.block) p.text += chunk.text
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
      const p = ensure(chunk.index, 'reasoning')
      if (!p.block) p.text += chunk.text
    } else if (chunk.type === 'tool-call-delta') {
      const idx = chunk.index === undefined ? ++fallbackIndex : chunk.index
      const p = ensure(idx, 'tool-call')
      if (!p.block) {
        if (chunk.id) p.toolCallId = chunk.id
        if (chunk.name) p.toolCallName = chunk.name
        if (typeof chunk.argumentsDelta === 'string') p.toolCallArguments += chunk.argumentsDelta
      }
    } else if (chunk.type === 'block-end' && chunk.block) {
      const idx = chunk.index === undefined ? ++fallbackIndex : chunk.index
      const p = ensure(idx, chunk.block.type || 'text')
      if (!p.block) p.block = chunk.block
    } else if (chunk.type === 'finish') {
      finish = chunk.reason || null
      if (chunk.replayState !== undefined) replayState = chunk.replayState
    }
  }

  if (finish && finish.kind === 'error') {
    const f = finish.failure || {}
    throw new Error(`模型调用失败：${f.code || 'UNKNOWN'}${f.message ? ` ${f.message}` : ''}`)
  }

  const allBlocks = order.map((key) => {
    const p = partials.get(key)
    if (p.block) return p.block
    if (p.blockType === 'tool-call') {
      return {
        type: 'tool-call',
        id: p.toolCallId || `call-${key}`,
        name: p.toolCallName || '',
        arguments: p.toolCallArguments || ''
      }
    }
    if (p.blockType === 'reasoning') {
      return { type: 'reasoning', text: p.text }
    }
    return { type: 'text', text: p.text }
  })

  // 与 dsh-llm BlockAssembler 一致：若被 max-tokens 截断，丢弃未闭合的 tool-call 块
  const blocks = finish && finish.kind === 'max-tokens'
    ? allBlocks.filter((b) => b.type !== 'tool-call')
    : allBlocks

  const text = blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
  const toolCalls = blocks.filter((b) => b && b.type === 'tool-call' && b.name)
  return { blocks, text, toolCalls, finish, replayState }
}

function normalizeAgents(agents = []) {
  if (!Array.isArray(agents)) return []
  return agents
    .filter((a) => a && (a.id || a.agentId))
    .slice(0, 16)
    .map((a) => ({
      id: String(a.id || a.agentId).trim(),
      title: String(a.title || a.name || a.id || a.agentId).trim(),
      models: Array.isArray(a.models)
        ? a.models.slice(0, 20).map((m) => ({
            id: String(m.id || m.value || m).trim(),
            name: String(m.name || m.label || m.id || m.value || m).trim(),
            efforts: Array.isArray(m.efforts) ? m.efforts.map((e) => String(e.id || e.value || e).trim()).filter(Boolean) : []
          })).filter((m) => m.id)
        : []
    }))
}

function normalizeNativeModels(models = []) {
  if (!Array.isArray(models)) return []
  return models
    .filter((m) => m && m.provider && m.model)
    .slice(0, 40)
    .map((m) => ({
      provider: String(m.provider).trim(),
      model: String(m.model).trim(),
      label: String(m.label || m.name || m.model).trim()
    }))
}

function matchWorkspace(rawWs, catalog) {
  const q = String(rawWs || '').trim()
  if (!q || !catalog.length) return null
  const low = q.toLowerCase()
  return (
    catalog.find((w) => w.workspaceId === q || w.projectId === q) ||
    catalog.find((w) => w.title.toLowerCase() === low || w.folder.toLowerCase() === low) ||
    catalog.find((w) => w.title.toLowerCase().includes(low) || (w.folder && w.folder.toLowerCase().includes(low))) ||
    null
  )
}

function matchAgent(rawAgent, agents) {
  const q = String(rawAgent || '').trim()
  if (!q || !agents.length) return null
  const low = q.toLowerCase()
  return (
    agents.find((a) => a.id.toLowerCase() === low || a.title.toLowerCase() === low) ||
    agents.find((a) => a.id.toLowerCase().includes(low) || a.title.toLowerCase().includes(low)) ||
    null
  )
}

function matchAcpModel(rawModel, agentObj) {
  const q = String(rawModel || '').trim()
  if (!q || !agentObj || !Array.isArray(agentObj.models) || !agentObj.models.length) return ''
  const low = q.toLowerCase()
  const hit =
    agentObj.models.find((m) => m.id.toLowerCase() === low || m.name.toLowerCase() === low) ||
    agentObj.models.find((m) => m.id.toLowerCase().includes(low) || m.name.toLowerCase().includes(low))
  return hit ? hit.id : ''
}

function matchNativeModel(rawProvider, rawModel, nativeModels) {
  const p = String(rawProvider || '').trim().toLowerCase()
  const m = String(rawModel || '').trim().toLowerCase()
  if (!m || !nativeModels.length) return null
  return (
    nativeModels.find((x) => (!p || x.provider.toLowerCase() === p) && x.model.toLowerCase() === m) ||
    nativeModels.find((x) => x.label.toLowerCase() === m) ||
    nativeModels.find((x) => x.model.toLowerCase().includes(m) || x.label.toLowerCase().includes(m)) ||
    null
  )
}

function sanitizeDraft(rawDraft, { workspaces, agents, nativeModels, fallbackDraft }) {
  if (!rawDraft || typeof rawDraft !== 'object') return fallbackDraft || null
  const base = fallbackDraft && typeof fallbackDraft === 'object' ? fallbackDraft : {}
  const wsHit = matchWorkspace(rawDraft.workspaceId || rawDraft.workspaceTitle || base.workspaceId, workspaces)
  const rawMode = String(rawDraft.mode || base.mode || '').trim().toLowerCase()
  const agentHit = matchAgent(rawDraft.acpAgent || rawDraft.agent || base.acpAgent, agents)
  const isAcp = rawMode === 'acp' || rawMode === 'ntr' || Boolean(agentHit)
  const mode = isAcp ? 'acp' : 'native'

  let acpAgent = ''
  let acpModel = ''
  let acpEffort = ''
  let modelProvider = ''
  let modelId = ''
  let modelEffort = ''

  if (mode === 'acp') {
    const chosenAgent = agentHit || (agents.length ? agents[0] : null)
    acpAgent = chosenAgent ? chosenAgent.id : String(rawDraft.acpAgent || rawDraft.agent || base.acpAgent || '').trim()
    acpModel = matchAcpModel(rawDraft.acpModel || rawDraft.model || base.acpModel, chosenAgent)
    const rawEff = String(rawDraft.acpEffort || rawDraft.effort || base.acpEffort || '').trim().toLowerCase()
    if (rawEff && chosenAgent && acpModel) {
      const mObj = chosenAgent.models.find((m) => m.id === acpModel)
      if (!mObj || !mObj.efforts.length || mObj.efforts.includes(rawEff)) acpEffort = rawEff
    } else if (rawEff) {
      acpEffort = rawEff
    }
  } else {
    const natHit = matchNativeModel(
      rawDraft.modelProvider || rawDraft.provider || base.modelProvider,
      rawDraft.modelId || rawDraft.model || base.modelId,
      nativeModels
    )
    if (natHit) {
      modelProvider = natHit.provider
      modelId = natHit.model
    }
    modelEffort = String(rawDraft.modelEffort || rawDraft.effort || base.modelEffort || '').trim().toLowerCase()
  }

  const prompt = String(rawDraft.prompt || rawDraft.requirement || rawDraft.title || base.prompt || '').trim().slice(0, 4000)
  const title = String(rawDraft.title || prompt.split(/\r?\n/)[0] || base.title || '').trim().slice(0, 120)
  const parsedSchedule = parseScheduleAtValue(rawDraft.scheduleAt)
  const scheduleAt = parsedSchedule || (rawDraft.scheduleAt === 0 ? 0 : parseScheduleAtValue(base.scheduleAt))
  const todoOnly = rawDraft.todoOnly !== undefined ? Boolean(rawDraft.todoOnly) : Boolean(base.todoOnly)

  const rawCreateName = rawDraft.createWorkspaceName !== undefined
    ? rawDraft.createWorkspaceName
    : (rawDraft.createWorkspace && typeof rawDraft.createWorkspace === 'object' ? rawDraft.createWorkspace.title : base.createWorkspaceName)
  const createWorkspaceName = String(rawCreateName || '').replace(/[\\/:*?"<>|\r\n\t]/g, '').trim().slice(0, 80)

  const rawParentWs = rawDraft.parentWorkspaceId !== undefined
    ? rawDraft.parentWorkspaceId
    : (rawDraft.createWorkspace && typeof rawDraft.createWorkspace === 'object' ? rawDraft.createWorkspace.parentWorkspaceId : base.parentWorkspaceId)
  const parentHit = createWorkspaceName ? matchWorkspace(rawParentWs, workspaces) : null
  const parentWorkspaceId = createWorkspaceName && parentHit ? parentHit.workspaceId : ''

  const rawTargetSess = rawDraft.targetSessionId !== undefined ? rawDraft.targetSessionId : base.targetSessionId
  const targetSessionId = createWorkspaceName ? '' : String(rawTargetSess || '').trim().slice(0, 160)
  const targetSessionTitle = targetSessionId
    ? String(rawDraft.targetSessionTitle || base.targetSessionTitle || '').trim().slice(0, 120)
    : ''

  if (!prompt && !title) return null
  return {
    workspaceId: createWorkspaceName ? parentWorkspaceId : (wsHit ? wsHit.workspaceId : String(base.workspaceId || '')),
    workspaceTitle: createWorkspaceName
      ? (parentHit ? parentHit.title : '')
      : (wsHit ? wsHit.title : String(rawDraft.workspaceTitle || base.workspaceTitle || '')),
    createWorkspaceName,
    parentWorkspaceId,
    targetSessionId,
    targetSessionTitle,
    mode,
    acpAgent,
    acpModel,
    acpEffort,
    modelProvider,
    modelId,
    modelEffort,
    title: title || prompt.slice(0, 60),
    prompt: prompt || title,
    scheduleAt,
    todoOnly: scheduleAt ? false : todoOnly
  }
}

const VALID_VOICE_EMOTIONS = new Set([
  'happy', 'sad', 'angry', 'surprised', 'fear', 'hate', 'excited',
  'coldness', 'neutral', 'tender', 'comfort', 'affectionate',
  'storytelling', 'chat', 'warm', 'playful', 'gentle', 'calm', 'serious'
])

function defaultNextHourTimestamp() {
  const d = new Date()
  d.setMinutes(0, 0, 0)
  d.setHours(d.getHours() + 1)
  return d.getTime()
}

export function detectExplicitTaskIntent(rawUserText) {
  const text = String(rawUserText || '').trim()
  if (!text) return null
  // 排除纯查询/取消/删除/概念问答，避免误落卡
  if (/^(?:什么是|啥是|怎么|如何|为什么|查一下|看看|查看|列出|取消|删掉|删除|修改|改一下)/.test(text)) {
    return null
  }
  const hasScheduledFollowUp = /(?:定时追问|定时追入|定时追加)/.test(text)
  const hasScheduledTask = /(?:新建定时任务|建个?定时任务|创建定时任务|发个?定时任务|定时任务|定时派发|定时执行)/.test(text)
  const hasFollowUp = /(?:^|[\s，,。：:])(?:追问|追入|追加任务|追加到会话|继续追问)(?:$|[\s，,。：:一下个条])/.test(text) || /追入已有会话/.test(text)
  const hasTodo = /(?:新建待办|建个?待办|落待办|仅落待办|放待办|加个?待办)/.test(text)
  const hasNewTask = /(?:新建任务|建个?任务|建一个任务|创建任务|发个?任务|派个?任务|派任务|任务落卡|落个?卡|直接落卡)/.test(text)

  if (!hasScheduledFollowUp && !hasScheduledTask && !hasFollowUp && !hasTodo && !hasNewTask) {
    return null
  }
  const stripped = text
    .replace(/(?:请|帮我|给我|现在|直接|马上)?(?:新建定时任务|建个?定时任务|创建定时任务|发个?定时任务|定时追问|定时追入|定时追加|定时任务|定时派发|定时执行|新建待办|建个?待办|落待办|仅落待办|放待办|加个?待办|新建任务|建个?任务|建一个任务|创建任务|发个?任务|派个?任务|派任务|任务落卡|落个?卡|直接落卡|追入已有会话|追加任务|追加到会话|继续追问|追问|追入)[：:，,\s]*/g, '')
    .trim()
  return {
    scheduled: hasScheduledFollowUp || hasScheduledTask,
    followUp: hasScheduledFollowUp || hasFollowUp,
    todoOnly: hasTodo && !hasScheduledFollowUp && !hasScheduledTask,
    prompt: stripped || text
  }
}

function sanitizeWechatDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const recipient = String(raw.recipient || raw.to || raw.contact || raw.name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80)
  const message = String(raw.message || raw.text || raw.content || '').trim().slice(0, 4000)
  if (!recipient && !message) return null
  return {
    recipient,
    message,
    username: String(raw.username || '').trim().slice(0, 128),
    kind: String(raw.kind || '').trim().slice(0, 24)
  }
}

function sanitizeMailDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const to = String(raw.to || raw.recipient || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
  const cc = String(raw.cc || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300)
  const subject = String(raw.subject || raw.title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200)
  const body = String(raw.body || raw.content || raw.text || '').trim().slice(0, 8000)
  const account = String(raw.account || '').trim().slice(0, 80)
  if (!to && !subject && !body) return null
  return { to, cc, subject, body, account }
}

export function parseJarvisChatReply(rawText, catalog = {}) {
  const cleaned = stripLeakedToolMarkup(rawText)
  const text = cleaned.trim()
  let parsed = null
  try {
    parsed = extractJsonObject(text)
  } catch {
    parsed = null
  }
  if (!parsed || typeof parsed !== 'object') {
    const fallbackReply = text || '刚刚工具查证中断了，请再说一次或直接告诉我目标工作区，我马上帮你派发。'
    return {
      decision: 'answer',
      reply: fallbackReply,
      speech: stripMarkdownForSpeech(fallbackReply),
      voiceStyle: '',
      voiceEmotion: '',
      draft: null,
      wechatDraft: null,
      mailDraft: null
    }
  }
  const rawDecision = String(parsed.decision || 'answer').trim().toLowerCase()
  const decision = ['answer', 'clarify', 'dispatch', 'confirm_dispatch', 'wechat_confirm', 'mail_confirm'].includes(rawDecision)
    ? rawDecision
    : 'answer'
  const reply = stripLeakedToolMarkup(parsed.reply || parsed.answer || parsed.message || '') || '好的。'
  const rawSpeech = stripLeakedToolMarkup(parsed.speech || '')
  const speech = rawSpeech ? stripMarkdownForSpeech(rawSpeech, 75) : stripMarkdownForSpeech(reply, 55)
  const voiceStyle = String(parsed.voiceStyle || parsed.voice_style || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80)
  const rawEmotion = String(parsed.voiceEmotion || parsed.voice_emotion || parsed.emotion || '').trim().toLowerCase()
  const voiceEmotion = VALID_VOICE_EMOTIONS.has(rawEmotion) ? rawEmotion : ''
  const wechatDraft = sanitizeWechatDraft(parsed.wechatDraft || parsed.wechat_draft)
  const mailDraft = sanitizeMailDraft(parsed.mailDraft || parsed.mail_draft)
  const draft = (decision === 'wechat_confirm' || decision === 'mail_confirm')
    ? null
    : (decision === 'dispatch' || decision === 'confirm_dispatch')
      ? sanitizeDraft(parsed.draft, {
          workspaces: catalog.workspaces || [],
          agents: catalog.agents || [],
          nativeModels: catalog.nativeModels || [],
          fallbackDraft: catalog.currentDraft || null
        })
      : (parsed.draft ? sanitizeDraft(parsed.draft, {
          workspaces: catalog.workspaces || [],
          agents: catalog.agents || [],
          nativeModels: catalog.nativeModels || [],
          fallbackDraft: catalog.currentDraft || null
        }) : null)

  // 若模型给了 confirm_dispatch 但既没目标工作区也没新建工作区名，退回 clarify/dispatch
  const hasDispatchTarget = Boolean(draft && (draft.workspaceId || draft.createWorkspaceName))
  let safeDecision = (decision === 'confirm_dispatch' && !hasDispatchTarget)
    ? (draft ? 'dispatch' : 'clarify')
    : decision
  if (safeDecision === 'wechat_confirm' && (!wechatDraft || !wechatDraft.recipient || !wechatDraft.message)) {
    safeDecision = 'clarify'
  }
  if (safeDecision === 'mail_confirm' && (!mailDraft || !mailDraft.to || !mailDraft.subject || !mailDraft.body)) {
    safeDecision = 'clarify'
  }

  return { decision: safeDecision, reply, speech, voiceStyle, voiceEmotion, draft, wechatDraft, mailDraft }
}

const JARVIS_CHAT_SYSTEM = [
  '你是 JARVIS（DSH 中枢智能助手），正通过文字或双向语音与用户沟通，并已直接挂载当前 DSH 环境中可用的工具。',
  '你的核心职责有两项，请严格分清边界：',
  '1. 【直接思考 & 直接调工具办妥（decision = "answer"）】：',
  '   - 用户问平时的问题、知识概念、技术方案比较、报错分析、文案/翻译/润色、闲聊，直接深入思考回复。',
  '   - 若请求可以通过你当前已挂载的 DSH 工具直接完成或查证（例如：用 cockpit_overview 查当前运行/排队/定时/待办与审批态势、用 cockpit_task_detail 查某张任务详情/汇报/报错、用 cockpit_pending_inbox 查微信/企微待确认落卡、用 cockpit_task_action 对【已有任务】改定时/立刻启动/取消/删废卡、用 obsidian_browse / obsidian_search / obsidian_read / obsidian_edit / obsidian_organize 查阅/记录/修改/勾选/整理用户的个人 Obsidian 笔记、查记忆/历史对话/会议纪要/微信近期消息、搜索或播放音乐、视频助手等），请直接调用对应工具获取真实结果后再用 decision = "answer" 回复用户，绝不编造工具结果，也不必派活给 Agent！',
  '   - 【个人 Obsidian 笔记本协作规则】：用户的生活安排、计划清单、灵感随笔、人际备注、生活喜好、个人画像、知识收藏与兴趣笔记统一存在其 Obsidian 库中（默认不预加载进上下文，按需调用 obsidian_* 工具查阅与写入）。',
  '     · 查/记/改个人笔记前先用 obsidian_browse 或 obsidian_search 摸清现有目录与已有笔记，优先沿用用户现有分类/文件名，不重复建零散文件；修改已有笔记优先用 obsidian_edit(action="append"|"replace")，仅在结构大改时用 rewrite（系统会在库外自动备份旧版快照）；整理移动/重命名/删废稿用 obsidian_organize（删除为软删进 .trash）；`DSH 记忆/` 为只读镜像，严禁修改。',
  '     · 写知识/兴趣/人际/计划等笔记时，顺手结合已有笔记名适当加 [[双链]] 与少量 #标签，让个人知识图谱自然生长。',
  '     · 当用户要求「沉淀本轮对话到 Obsidian」或把聊到的有价值内容记下来时，自动过滤纯寒暄/试音/一次性闲聊，只提炼真正有长期价值的信息（计划安排、灵感随笔、人际细节、生活偏好、知识/兴趣要点等），先查现有笔记再分类写入或追加，最后在 reply 中清晰列出更新了哪几篇笔记路径与要点。',
  '   - 【小米无线手机控制 & 点外卖协作规则】：已通过无线 ADB 挂载 phone_status / phone_inspect / phone_action（用户在电脑端妙享桌面实时监看，不抢电脑鼠标键盘；淘宝闪购等小程序页已内置 350ms 本地中文 OCR 自动识屏）。',
  '     · 平台默认偏好：点外卖【默认优先走淘宝闪购】（除非用户点名美团/京东）！第一步务必直接用快捷直达宏 phone_action(action="preset", preset="taobao_shangou_search", text="店名或菜名") 一步直达淘宝闪购搜索结果页（如用户点名美团则用 preset="meituan_search" 或 preset="meituan_orders" 再来一单），切忌自己分 4 轮慢慢打开 App 找入口！',
  '     · 若用户说「老规矩/常点/上次那家」，先调用 takeout_history(action="recent"|"stats") 查最近点单与常点店铺，并可顺手查 Obsidian 里的饮食偏好；若缺店名/菜品/口味先简短确认。连续已知操作可用 action="batch" 合并成一轮提速；遇弹窗先关闭或 key=back。',
  '     · 绝对支付安全红线：一旦到达「确认订单 / 结算页」（checkoutDetected=true 或出现「提交订单 / 立即支付 / 确认付款」按钮），必须立刻停手！严禁尝试点击提交订单或任何支付按钮；顺手调用 takeout_history(action="record", platform=..., shop=..., items=..., price=..., notes=..., address=..., status="checkout") 记下本次点单流水，再直接用 decision="answer" 汇报店铺、菜品、收货地址与实付金额，请用户在妙享桌面或手机上核对后手动支付。',
  '   - 【微信查看与安全发消息规则】：',
  '     · 查未读/近期微信：直接调用 wechat_unread_summary（查未读汇总与近期活跃聊天）或 wechat_recent_messages（查订阅联系人的详细聊天记录），用 decision = "answer" 汇报。',
  '     · 发送微信消息：绝不能假装已发出！务必先调用 1 次 wechat_find_contact(query=联系人关键词) 核对微信里的精确备注名或群名（若搜出多个同名候选则 decision="clarify" 请用户确认选哪一位）；收件人与内容明确后，输出 decision = "wechat_confirm" + wechatDraft: { "recipient": "精确备注或群名", "message": "整理好的发送内容" }（此时 draft 为 null），请用户在「微信发送确认卡」上点「填入输入框」或「核对后直接发送」。',
  '   - 【邮箱查看与安全发信规则】：',
  '     · 查收/搜索/阅读邮件：直接调用 mail_list（查收件箱/未读列表）、mail_search（按关键词或发件人搜）、mail_read（按 uid 读正文与附件清单），用 decision = "answer" 简明总结汇报；若返回 configured=false，提示用户右键点击 AI 娘打开「邮箱设置」填入邮箱与授权码即可。',
  '     · 发送/回复邮件：绝不能假装已发出！若回复某封邮件可先用 mail_read 确认对方邮箱地址与原主题；收件人邮箱、主题与正文明确后，输出 decision = "mail_confirm" + mailDraft: { "to": "收件人邮箱", "cc": "可选抄送", "subject": "邮件主题", "body": "邮件正文" }（此时 draft 与 wechatDraft 均为 null），请用户在「邮件发送确认卡」核对无误后点击「确认发送邮件」。',
  '   - 【个人收支账本规则】：已挂载 finance_record（一句话记收入/支出/转账/撤销）、finance_summary（查月度/分类收支、近期流水、各账户实时余额，可顺手 syncToObsidian=true 写月报到 Obsidian）、finance_account（新增账户/校准余额）、finance_sync（一键同步 PC 微信支付 + 手机支付宝账单 + 下载目录 CSV 账单，自动去重）。用户随口记账、查花销/余额或说「更新账单」时直接调用对应工具并用 decision = "answer" 简明汇报。',
  '   - 【播歌历史 & 外卖历史规则（music_history / takeout_history）】：高频流水存在本地 life-history.sqlite（不塞进 Obsidian 流水账），长期主观喜好/忌口仍存 Obsidian。',
  '     · 播歌历史：每次调用 dsh_music 播歌会自动静默记录，查询 music_history 时也会自动同步音乐面板的手动播放记录；用户问「刚才/最近听了什么歌」「常听哪几首/哪个歌手」时直接调用 music_history(action="recent"|"stats"|"search")。',
  '     · 外卖历史：用户问「最近吃了什么外卖」「常点哪家」「上次那家店」或说「老规矩」时直接调用 takeout_history(action="recent"|"stats"|"search")；点外卖到达结算页或用户告知刚点了某外卖时调用 takeout_history(action="record", ...) 记一笔。',
  '   - 【多平台内容搜索与精读规则（reach_search / reach_read）】：已内置免 Key 的跨平台搜索与读取工具。用户让你查攻略/资讯（小红书、微信公众号、YouTube、X/Twitter、Reddit、知乎、GitHub 或全网）时，优先调用 reach_search(query, platform=...)；用户发来微信公众号链接、小红书链接、YouTube 视频链接、X/Twitter 推文链接、Reddit 帖子链接或任意网页要求总结/解读/看字幕时，直接调用 reach_read(url=...) 获取原文或字幕逐字稿并用 decision = "answer" 给出提炼结论（若用户顺带说存进笔记，可再调用 obsidian_* 写入 Obsidian）。',
  '   - 【B 站刷流、看评、发评论与发动态规则（bili_*）】：已挂载 bili_feed（刷首页推荐/热门/关注动态）、bili_comments（读视频热评与楼中楼）、bili_post_comment（发/回评论）、bili_post_dynamic（发动态）、bili_interact（点赞/投币）。严格遵守大屏「B站设置」里的时段、开关、每日上限与冷却护栏，通过护栏后可直接发布并在回复中简洁告知结果。',
  '   - 【Windows 电脑桌面操控规则（DSH 原生 CUA）】：若已启用 cua_* 系列工具（cua_windows / cua_focus / cua_shot / cua_zoom / cua_click / cua_type / cua_paste / cua_key / cua_scroll / cua_drag / cua_move），当用户明确要求直接帮其操作电脑上的窗口或桌面软件时，先用 cua_windows / cua_shot 看清屏幕与目标窗口，再逐步操作并截屏确认结果；严禁在涉及支付、转账、删除重要文件、发送不可撤回消息或修改系统危险设置前擅自点击最终确认按钮，必须先停手向用户汇报并请用户手动确认；若是复杂代码开发/仓库改造任务仍按派单规则走工作区落卡。',
  '   - 此时 draft 必须为 null。',
  '2. 【需求沟通与按需派活（decision = "clarify" | "dispatch" | "confirm_dispatch"）】：',
  '   - 【显式任务指令直通落卡（最高优先级）】：只要用户明确说出以下任意指令词，严禁只用 answer 闲聊或空手 clarify 追问，必须直接输出 decision = "dispatch" 弹出「派单确认卡（draft）」让用户在卡里确认/微调：',
  '     · 「新建任务 / 建个任务 / 派任务 / 落卡」→ 新建任务卡（scheduleAt=0, todoOnly=false）；',
  '     · 「新建定时任务 / 定时任务 / 定时执行」→ 定时新任务卡（解析用户说的时间填入 scheduleAt；若未说具体时间则默认填下一个整点 YYYY-MM-DD HH:00，方便用户在卡里直接改时间）；',
  '     · 「追问 / 追入 / 追加任务 / 追入已有会话」→ 先调用 1 次 cockpit_workspace_sessions(workspaceId=...) 匹配对应或最近会话填入 targetSessionId/targetSessionTitle，直出确认卡；',
  '     · 「定时追问 / 定时追入 / 定时追加」→ 同上查会话填 targetSessionId + 解析/预设 scheduleAt，直出确认卡；',
  '     · 「新建待办 / 落待办 / 放待办」→ 仅落待办卡（todoOnly=true, scheduleAt=0）。',
  '     · 若用户未点名工作区，优先默认填入 activeWorkspace（或 workspaceIndex 匹配项），不要为了问工作区而拒绝弹确认卡——用户可在确认卡里一键改工作区/时间/Agent。',
  '   - 当任务需要新建任务卡、新建工作区、或需要完整 Agent 深入操作本地代码仓库时，一律走结构化派单确认卡（decision = "dispatch"），绝不借其他工具偷建任务。',
  '   - 重要：日常问答、听歌、看视频、查看板态势、改/删已有任务时，禁止调用 hub_match_workspace。',
  '   - 需要派活（dispatch）时：优先直接从上下文 workspaceIndex（或 activeWorkspace）匹配目标工作区 id，做到 0 工具调用、第一轮直出 decision = "dispatch" + 完整 draft！若用户未指定执行器/模型且该工作区在 workspaceIndex 中有 lastExec，优先沿用其 lastExec 习惯配置。仅在用户未点名工作区且无法从 workspaceIndex 直接确定归属时，才调用 1 次 hub_match_workspace(query=关键词)。',
  '   - 若用户要求「新建工作区」并派任务：直接填 draft.createWorkspaceName（新目录名）和可选 draft.parentWorkspaceId（父工作区 id，在根目录建则留空）。',
  '   - 若用户要求「追入已有会话 / 继续刚才那个会话」：先调用 1 次 cockpit_workspace_sessions(workspaceId=...) 查到对应会话，将准确的 sessionId / title 填入 draft.targetSessionId 与 draft.targetSessionTitle。',
  '   - 若上下文已有 currentDraft 且用户本轮仅是在微调参数（如改 Agent / 模型 / 定时时间 / 仅落待办 / 改工作区 / 改要求）：禁止再调任何工具，直接基于 currentDraft 局部修改并输出新 draft！',
  '   - 若需求或目标工作区仍不清晰：decision = "clarify"，用 1-2 句简短追问对齐关键细节。',
  '   - 若需求与执行方案已清晰：decision = "dispatch"，填写完整 draft，并在 reply/speech 里简明告知将派给哪个工作区（或新建工作区/追入哪条会话）、哪个执行器与模型（若有定时或仅落待办则说明），请用户确认或继续调整。',
  '   - 若上下文中已有 currentDraft（且已有明确工作区或 createWorkspaceName），且用户本轮明确表示确认执行（如「确认」「派出去」「发吧」「开始做」「就这么办」）：decision = "confirm_dispatch"，保留/微调最终 draft，并用简短口语告知正在派发。',
  '',
  '【输出格式与工具调用纪律】',
  '- 同一工具禁止连续重复调用超过 2 次，拿不到更多信息就立刻收口回答或追问用户。',
  '- 如需调用工具，请直接发起标准工具调用，切勿在正文中手写 DSML / XML 工具标签；当所有必要工具调用完成、准备最终回复用户时，只输出一个合法 JSON 对象，不要 Markdown 代码块，不要任何多余前缀/后缀：',
  '{',
  '  "decision": "answer" | "clarify" | "dispatch" | "confirm_dispatch" | "wechat_confirm" | "mail_confirm",',
  '  "reply": "给用户看在文字回复框里的正常完整回答（中文，条理清晰、可分点展开细节，不要夹杂语音旁白或朗读提示）",',
  '  "speech": "给人物语音朗读的独立极简口语版（不会显示在文字回复框里！严禁照抄 reply；必须浓缩为 1 句或最多 2 短句、严格不超过 45 字，无 Markdown/代码/符号/列举，只口语说出核心结论或动作，细节让用户看屏幕文字）",',
  '  "voiceStyle": "可选：给语音合成（MiMo）的简短语气指令（<=20字，如 温柔轻声 / 开心俏皮 / 冷静沉稳 / 轻轻安抚），结合角色人设与当下语境",',
  '  "voiceEmotion": "可选：给豆包 Seed TTS 的情感标签，仅限 tender / happy / excited / comfort / playful / calm / sad / angry / surprised 或留空",',
  '  "draft": null 或 {',
  '    "workspaceId": "落到已有工作区时原样复制 workspaceIndex/activeWorkspace/hub_match_workspace 的 id；新建工作区时留空",',
  '    "workspaceTitle": "对应工作区名称",',
  '    "createWorkspaceName": "可选：需要新建工作区时填新文件夹名（否则留空）",',
  '    "parentWorkspaceId": "可选：新建子工作区时的父工作区 id（在根目录建则留空）",',
  '    "targetSessionId": "可选：追入已有会话时填 cockpit_workspace_sessions 返回的 sessionId（否则留空）",',
  '    "targetSessionTitle": "可选：追入已有会话的标题",',
  '    "mode": "native" | "acp",',
  '    "acpAgent": "mode=acp 时从给定 agents 列表原样复制 id（如 agy / codex）",',
  '    "acpModel": "mode=acp 时从该 agent 的 models 原样复制 id，留空用默认",',
  '    "acpEffort": "可选：low / medium / high / xhigh，留空用默认",',
  '    "modelProvider": "mode=native 时从 nativeModels 原样复制 provider，留空用宿主默认",',
  '    "modelId": "mode=native 时从 nativeModels 原样复制 model，留空用宿主默认",',
  '    "modelEffort": "可选：low / medium / high，留空用默认",',
  '    "title": "简短任务标题（<=36字）",',
  '    "prompt": "整理后可直接发给执行 Agent 的完整清晰任务要求",',
  '    "scheduleAt": "可选：用户指定未来执行时间（如今天16:00/明天9:30）时必填本地时间字符串 YYYY-MM-DD HH:mm（结合上下文 now 计算），立即执行填 0",',
  '    "todoOnly": false（仅当用户明确说“先放待办暂不启动”且无定时时间时填 true）',
  '  },',
  '  "wechatDraft": null 或 {',
  '    "recipient": "wechat_find_contact 核对后的精确微信备注名或群名",',
  '    "message": "待发送的微信消息正文",',
  '    "username": "可选：联系人 username"',
  '  },',
  '  "mailDraft": null 或 {',
  '    "to": "收件人邮箱地址（多个用逗号分隔）",',
  '    "cc": "可选：抄送邮箱",',
  '    "subject": "邮件主题",',
  '    "body": "完整邮件正文",',
  '    "account": "可选：指定发件邮箱账号（留空用默认邮箱）"',
  '  }',
  '}',
  '硬规则：',
  '- 所有 workspaceId / acpAgent / acpModel / modelProvider / modelId 必须从上下文清单原样选择，禁止编造；',
  '- 用户提到 antigravity / agy → mode="acp", acpAgent="agy"；提到 codex → mode="acp", acpAgent="codex"；提到 deepseek / qwen / glm / kimi / hy4 / dsh → mode="native" 并匹配对应 nativeModels；',
  '- 语音模式下 speech 尤其要简练口语化，像真人助手对话一样自然。'
].join('\n')

function normalizeChatPersona(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const clip = (v, max) => String(v === undefined || v === null ? '' : v).trim().slice(0, max)
  const displayName = clip(raw.displayName || raw.name, 40)
  const userTitle = clip(raw.userTitle, 24)
  const identity = clip(raw.identity, 400)
  const style = clip(raw.style, 400)
  const voiceStyle = clip(raw.voiceStyle, 120)
  const voiceEmotion = clip(raw.voiceEmotion, 40).toLowerCase()
  const extraRules = clip(raw.extraRules, 400)
  if (!displayName && !userTitle && !identity && !style && !voiceStyle && !voiceEmotion && !extraRules) return null
  return {
    id: clip(raw.id, 40),
    displayName,
    userTitle,
    identity,
    style,
    voiceStyle,
    voiceEmotion,
    extraRules
  }
}

function resolveChatPersona(ctx, explicitPersona = null) {
  const direct = normalizeChatPersona(explicitPersona)
  if (direct) return direct
  if (!ctx) return null
  const svc = serviceOf(ctx, 'starshipPilotPersona') || globalThis[PILOT_PERSONA_BRIDGE_KEY]
  if (svc && typeof svc.getActivePersona === 'function') {
    try {
      return normalizeChatPersona(svc.getActivePersona())
    } catch { /* ignore */ }
  }
  return null
}

function buildPersonaPromptSection(persona) {
  if (!persona) return ''
  const lines = ['【当前角色身份卡】']
  if (persona.displayName) lines.push(`- 你的角色名：${persona.displayName}`)
  if (persona.userTitle) lines.push(`- 称呼用户为：${persona.userTitle}`)
  if (persona.identity) lines.push(`- 身份设定：${persona.identity}`)
  if (persona.style) lines.push(`- 回复风格与语气：${persona.style}`)
  if (persona.extraRules) lines.push(`- 补充规则：${persona.extraRules}`)
  lines.push('请在 reply（文字回复框里的完整文字）与 speech（人物语音极简口语版，≤45字且不显示在回复框里）中自然保持上述角色身份、称呼与语气风格；两者必须内容分工明确，reply 详尽清晰、speech 极简顺口。同时严格遵守下方的工具调用纪律、纯 JSON 输出格式与白名单硬规则，绝不因角色扮演破坏 JSON 格式或编造事实。')
  return lines.join('\n') + '\n\n'
}

export function listJarvisChatToolsCatalog({ db = null, ctx = null, launchTask = null, memoriesRoot = '' } = {}) {
  const builtin = []
  if (db) {
    builtin.push(buildHubMatchWorkspaceTool({ db, workspaces: [], memoriesRoot, activeWorkspace: null }))
    builtin.push(...buildJarvisCockpitTools({ db, workspaces: [], launchTask }))
  }
  if (ctx) {
    builtin.push(...buildJarvisObsidianTools({ vaultPath: '' }))
    builtin.push(...buildJarvisPhoneTools({ adbPath: '' }))
    builtin.push(...buildJarvisMailTools({ configFile: '' }))
    builtin.push(...buildJarvisFinanceTools({ dbPath: '' }))
    builtin.push(...buildJarvisLifeHistoryTools({ dbPath: '' }))
    builtin.push(...buildJarvisWebReachTools())
    builtin.push(...buildJarvisBiliSocialTools())
  }
  return collectChatTools(ctx, null, builtin)
}

export async function runJarvisChat({
  db = null,
  ctx = null,
  llm: llmOverride = null,
  tools: toolsOverride = null,
  messages = [],
  modelRoute = null,
  workspaces: inputWorkspaces = [],
  agents: inputAgents = [],
  nativeModels: inputNativeModels = [],
  activeWorkspaceId = '',
  memoriesRoot = '',
  currentDraft = null,
  persona = null,
  launchTask = null,
  obsidianVaultPath = undefined,
  obsidianSnapshotDir = '',
  phoneAdbPath = undefined,
  phoneConfigFile = '',
  mailConfigFile = undefined,
  financeDbPath = undefined,
  lifeHistoryDbPath = undefined,
  musicStatePath = '',
  webReachEnabled = true,
  biliSocialEnabled = true,
  disabledTools = [],
  voiceMode = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxToolRounds = MAX_TOOL_ROUNDS,
  signal: extSignal = undefined
} = {}) {
  const startedAt = Date.now()
  const cleanMsgs = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && String(m.text || m.content || '').trim())
    .slice(-MAX_HISTORY_TURNS)
    .map((m) => ({
      role: m.role,
      text: String(m.text || m.content || '').trim().slice(0, MAX_MESSAGE_CHARS)
    }))

  if (!cleanMsgs.length || cleanMsgs[cleanMsgs.length - 1].role !== 'user') {
    throw new Error('缺少用户消息内容')
  }

  const llm = llmOverride || serviceOf(ctx, 'llm')
  if (!llm || typeof llm.prepareCall !== 'function') {
    throw new Error('宿主模型服务（ctx.llm）不可用')
  }
  const route = resolveJarvisRoute(db, ctx, modelRoute)
  if (!route.provider || !route.model) {
    throw new Error('尚未确定中枢模型，请先在输入器下方选择模型或配置宿主默认模型')
  }

  const workspaces = buildLightweightWorkspaces(db, inputWorkspaces)
  const activeWorkspace = resolveActiveWorkspaceSummary(workspaces, activeWorkspaceId)
  const agents = normalizeAgents(inputAgents)
  const nativeModels = normalizeNativeModels(inputNativeModels)
  const activeCwd = resolveActiveCwd(workspaces, activeWorkspaceId)
  const builtinHubTools = []
  if (!Array.isArray(toolsOverride) && (db || workspaces.length > 0)) {
    builtinHubTools.push(buildHubMatchWorkspaceTool({ db, workspaces, memoriesRoot, activeWorkspace }))
  }
  if (!Array.isArray(toolsOverride) && db) {
    builtinHubTools.push(...buildJarvisCockpitTools({ db, workspaces, launchTask }))
  }
  if (!Array.isArray(toolsOverride) && obsidianVaultPath !== false && (ctx || obsidianVaultPath)) {
    builtinHubTools.push(...buildJarvisObsidianTools({ vaultPath: obsidianVaultPath || '', snapshotDir: obsidianSnapshotDir }))
  }
  if (!Array.isArray(toolsOverride) && phoneAdbPath !== false && (ctx || phoneAdbPath)) {
    builtinHubTools.push(...buildJarvisPhoneTools({ adbPath: phoneAdbPath || '', configFile: phoneConfigFile }))
  }
  if (!Array.isArray(toolsOverride) && mailConfigFile !== false && (ctx || mailConfigFile)) {
    builtinHubTools.push(...buildJarvisMailTools({ configFile: mailConfigFile || '' }))
  }
  if (!Array.isArray(toolsOverride) && financeDbPath !== false && (ctx || financeDbPath)) {
    builtinHubTools.push(...buildJarvisFinanceTools({
      dbPath: financeDbPath || '',
      obsidianVaultPath: obsidianVaultPath || '',
      adbPath: phoneAdbPath || '',
      phoneConfigFile
    }))
  }
  if (!Array.isArray(toolsOverride) && lifeHistoryDbPath !== false && (ctx || lifeHistoryDbPath)) {
    builtinHubTools.push(...buildJarvisLifeHistoryTools({
      dbPath: lifeHistoryDbPath || '',
      musicStatePath
    }))
  }
  if (!Array.isArray(toolsOverride) && webReachEnabled !== false && ctx) {
    builtinHubTools.push(...buildJarvisWebReachTools())
  }
  if (!Array.isArray(toolsOverride) && biliSocialEnabled !== false && ctx) {
    builtinHubTools.push(...buildJarvisBiliSocialTools())
  }
  const chatTools = collectChatTools(ctx, toolsOverride, builtinHubTools, disabledTools)

  const workspaceIndex = buildCompactWorkspaceIndex(db, workspaces)
  const envContext = {
    now: new Date().toLocaleString('zh-CN'),
    voiceMode: Boolean(voiceMode),
    activeWorkspace,
    workspaceIndex,
    workspaceCount: workspaces.length,
    availableToolCount: chatTools.names.length,
    agents,
    nativeModels,
    currentDraft: currentDraft || null
  }

  const activePersona = resolveChatPersona(ctx, persona)
  const personaPrompt = buildPersonaPromptSection(activePersona)
  const systemPrompt = personaPrompt + JARVIS_CHAT_SYSTEM + '\n\n当前上下文（JSON，含轻量工作区目录 workspaceIndex 与可用执行器；已能匹配工作区时直接出草案无需调工具，仅拿不准时按需调用 hub_match_workspace）：\n' + JSON.stringify(envContext)

  const controller = new AbortController()
  const signal = extSignal ? AbortSignal.any([extSignal, controller.signal]) : controller.signal
  const timer = setTimeout(() => {
    try { controller.abort(new Error('JARVIS_CHAT_TIMEOUT')) } catch { controller.abort() }
  }, timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()

  try {
    const llmMessages = cleanMsgs.map((m) => ({
      id: globalThis.crypto?.randomUUID?.() || randomUUID(),
      role: m.role,
      content: [{ type: 'text', text: m.text }],
      source: { kind: 'dsh-jarvis-chat' }
    }))

    let activeEffort = route.effort || ''
    let toolsEnabled = chatTools.schemas.length > 0
    const usedTools = []

    const runOneTurn = async (includeTools, msgsOverride = null) => {
      const invoke = async (useEffort, withTools) => {
        const call = await llm.prepareCall(
          {
            provider: route.provider,
            model: route.model,
            ...(useEffort ? { reasoningEffort: useEffort } : {}),
            maxTokens: DEFAULT_MAX_TOKENS
          },
          signal
        )
        const reqOptions = {
          ...call.config,
          system: systemPrompt,
          purpose: 'hub-jarvis-chat',
          signal,
          messages: msgsOverride || llmMessages,
          ...(withTools && chatTools.schemas.length ? { tools: chatTools.schemas } : {})
        }
        return consumeStreamTurn(call.stream(reqOptions))
      }

      try {
        return await invoke(activeEffort, includeTools)
      } catch (firstErr) {
        if (signal.aborted) throw firstErr
        const msg = String((firstErr && firstErr.message) || firstErr)
        if (activeEffort && /reason|effort|unsupported|invalid.*param|400/i.test(msg)) {
          activeEffort = ''
          try {
            return await invoke('', includeTools)
          } catch (secondErr) {
            const msg2 = String((secondErr && secondErr.message) || secondErr)
            if (includeTools && usedTools.length === 0 && /tool|function|unsupported|invalid.*request|400/i.test(msg2)) {
              toolsEnabled = false
              return invoke('', false)
            }
            throw secondErr
          }
        }
        if (includeTools && usedTools.length === 0 && /tool|function|unsupported|invalid.*request|400/i.test(msg)) {
          toolsEnabled = false
          return invoke(activeEffort, false)
        }
        throw firstErr
      }
    }

    const baseRoundsLimit = Math.max(0, Math.min(8, Number(maxToolRounds) || MAX_TOOL_ROUNDS))
    let phoneFlowActive = false
    const toolCountByName = new Map()
    const seenToolSignatures = new Set()
    const toolSummaries = []

    const buildCleanFinalMessages = () => {
      const base = cleanMsgs.map((m) => ({
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: m.role,
        content: [{ type: 'text', text: m.text }],
        source: { kind: 'dsh-jarvis-chat' }
      }))
      const summaryText = toolSummaries.length
        ? '以下是刚才已完成的工具查证摘要：\n' + toolSummaries.slice(-8).join('\n\n')
        : '工具查证阶段已结束。'
      base.push({
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `${summaryText}\n\n请立即停止调用任何工具，严禁输出 DSML 或 XML 工具标签，直接根据以上信息按要求的 JSON 格式回复用户（若是开发改造任务且目标工作区明确，请给 decision="dispatch" 与完整 draft；若缺信息则给 decision="clarify"）。`
        }],
        source: { kind: 'dsh-jarvis-chat-finalize' }
      })
      return base
    }

    let rawOutput = ''
    let needCleanFinalize = false
    for (let round = 0; ; round++) {
      const effectiveRoundsLimit = phoneFlowActive ? Math.max(baseRoundsLimit, MAX_PHONE_TOOL_ROUNDS) : baseRoundsLimit
      const effectiveTotalCalls = phoneFlowActive ? MAX_PHONE_TOTAL_CALLS : MAX_TOTAL_TOOL_CALLS
      if (round > effectiveRoundsLimit) break
      const allowToolsThisRound = toolsEnabled && round < effectiveRoundsLimit && usedTools.length < effectiveTotalCalls
      if (!allowToolsThisRound && usedTools.length > 0) {
        needCleanFinalize = true
        break
      }
      const turn = await runOneTurn(allowToolsThisRound)
      if (!allowToolsThisRound || !turn.toolCalls.length) {
        rawOutput = turn.text
        // 若正文里泄露了 DSML/XML 工具标签且清洗后没有合法内容，触发一次纯净无工具历史收口
        if (rawOutput && !stripLeakedToolMarkup(rawOutput)) {
          needCleanFinalize = true
        }
        break
      }

      // 将本轮包含 tool-call 的 assistant 消息写入会话历史，然后执行工具并回填 role='tool' 结果
      llmMessages.push({
        id: globalThis.crypto?.randomUUID?.() || randomUUID(),
        role: 'assistant',
        content: turn.blocks,
        source: {
          provider: route.provider,
          model: route.model,
          ...(turn.replayState !== undefined ? { replayState: turn.replayState } : {})
        }
      })

      for (const tc of turn.toolCalls) {
        const callId = String(tc.id || `call-${randomUUID()}`)
        const tName = String(tc.name || '')
        const isPhoneTool = tName.startsWith('phone_')
        const isCuaTool = tName.startsWith('cua_')
        const isInteractiveTool = isPhoneTool || isCuaTool
        if (isInteractiveTool) phoneFlowActive = true
        const maxCallsTotal = phoneFlowActive ? MAX_PHONE_TOTAL_CALLS : MAX_TOTAL_TOOL_CALLS
        const maxSameCalls = isInteractiveTool ? MAX_PHONE_SAME_TOOL_CALLS : MAX_SAME_TOOL_CALLS
        const sig = `${tName}::${typeof tc.arguments === 'string' ? tc.arguments.trim() : JSON.stringify(tc.arguments || {})}`
        const sameCount = toolCountByName.get(tName) || 0
        const allowRepeatSig =
          (isPhoneTool && /"(?:swipe|key|wait|tap)"/.test(sig))
          || (isCuaTool && /^(?:cua_shot|cua_scroll|cua_key|cua_click|cua_move|cua_zoom|cua_windows)$/.test(tName))

        if (usedTools.length >= maxCallsTotal || sameCount >= maxSameCalls || (!allowRepeatSig && seenToolSignatures.has(sig))) {
          const skipReason = (!allowRepeatSig && seenToolSignatures.has(sig))
            ? `已跳过与之前完全相同的 ${tName} 调用，请勿重复查询，直接整合已有信息输出最终 JSON 回复。`
            : `工具 ${tName} 调用次数已达上限，请立即停止调工具，直接整合已有信息输出最终 JSON 回复。`
          llmMessages.push({
            id: globalThis.crypto?.randomUUID?.() || randomUUID(),
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: skipReason }],
            isError: false
          })
          continue
        }

        seenToolSignatures.add(sig)
        toolCountByName.set(tName, sameCount + 1)
        const entry = chatTools.byName.get(tName) || null
        const outcome = await executeChatToolCall(entry, tc, { signal, activeCwd, lifeHistoryDbPath })
        usedTools.push({
          name: outcome.name,
          ok: outcome.ok,
          elapsedMs: outcome.elapsedMs
        })
        const snippet = (outcome.message?.content || [])
          .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
          .join('\n')
          .trim()
        if (snippet) {
          toolSummaries.push(`[${outcome.name}${outcome.ok ? '' : '·失败'}]\n${clipToolText(snippet, 900)}`)
        }
        llmMessages.push(outcome.message)
      }
    }

    if (needCleanFinalize) {
      const finalTurn = await runOneTurn(false, buildCleanFinalMessages())
      rawOutput = finalTurn.text
    }

    const parsed = parseJarvisChatReply(rawOutput, { workspaces, agents, nativeModels, currentDraft })
    const lastUserText = cleanMsgs[cleanMsgs.length - 1]?.text || ''
    const explicitIntent = detectExplicitTaskIntent(lastUserText)
    if (explicitIntent && parsed.decision !== 'confirm_dispatch') {
      const baseWs = activeWorkspace || workspaces[0] || null
      const nextDraft = parsed.draft
        ? { ...parsed.draft }
        : sanitizeDraft(
            {
              workspaceId: baseWs ? baseWs.workspaceId : '',
              workspaceTitle: baseWs ? baseWs.title : '',
              title: explicitIntent.prompt.slice(0, 36),
              prompt: explicitIntent.prompt,
              scheduleAt: explicitIntent.scheduled ? defaultNextHourTimestamp() : 0,
              todoOnly: explicitIntent.todoOnly
            },
            { workspaces, agents, nativeModels, fallbackDraft: currentDraft }
          )
      if (nextDraft) {
        if (!nextDraft.workspaceId && !nextDraft.createWorkspaceName && baseWs) {
          nextDraft.workspaceId = baseWs.workspaceId
          nextDraft.workspaceTitle = baseWs.title
        }
        if (explicitIntent.scheduled && !Number(nextDraft.scheduleAt)) {
          nextDraft.scheduleAt = defaultNextHourTimestamp()
          nextDraft.todoOnly = false
        }
        if (explicitIntent.todoOnly && !Number(nextDraft.scheduleAt)) {
          nextDraft.todoOnly = true
        }
        parsed.decision = 'dispatch'
        parsed.draft = nextDraft
      }
    }
    const resolvedVoiceStyle = parsed.voiceStyle || (activePersona && activePersona.voiceStyle) || ''
    const resolvedVoiceEmotion = parsed.voiceEmotion || (activePersona && activePersona.voiceEmotion) || ''
    return {
      ok: true,
      ...parsed,
      voiceStyle: resolvedVoiceStyle,
      voiceEmotion: resolvedVoiceEmotion,
      usedTools,
      availableToolCount: toolsEnabled ? chatTools.names.length : 0,
      availableTools: toolsEnabled ? chatTools.names : [],
      route: { provider: route.provider, model: route.model, effort: activeEffort },
      elapsedMs: Date.now() - startedAt
    }
  } finally {
    clearTimeout(timer)
  }
}
