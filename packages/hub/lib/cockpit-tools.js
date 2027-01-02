import * as ledger from './ledger.js'

function pad2(n) {
  return n < 10 ? `0${n}` : String(n)
}

export function formatLocalDateTime(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function parseScheduleAtValue(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null || raw === '' || raw === false || raw === 0) return 0
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > nowMs ? Math.round(raw) : 0
  }
  const s = String(raw).trim()
  if (!s || s === '0') return 0
  if (/^\d{10,15}$/.test(s)) {
    const n = Number(s)
    const ms = s.length <= 10 ? n * 1000 : n
    return Number.isFinite(ms) && ms > nowMs ? Math.round(ms) : 0
  }
  const normalized = s
    .replace(/\//g, '-')
    .replace(/^(\d{4}-\d{1,2}-\d{1,2})\s+(\d{1,2}:\d{2}(?::\d{2})?)$/, '$1T$2')
  const parsed = Date.parse(normalized)
  return Number.isFinite(parsed) && parsed > nowMs ? Math.round(parsed) : 0
}

function parseJsonSafe(raw, fallback = {}) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    return parsed && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

function clipText(raw, max = 240) {
  const s = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function summarizeTaskRow(row, nowMs) {
  const meta = parseJsonSafe(row.card_meta, {})
  const sched = Number(row.schedule_at) || 0
  const item = {
    taskId: String(row.task_id || ''),
    shortId: String(row.task_id || '').slice(0, 8),
    title: String(row.title || ''),
    state: String(row.state || ''),
    workspaceId: String(row.workspace_id || row.project_workspace_id || ''),
    workspaceTitle: String(row.project_title || row.workspace_id || ''),
    updatedAt: Number(row.updated_at || 0),
    updatedTime: formatLocalDateTime(row.updated_at)
  }
  if (sched > 0) {
    item.scheduleAt = sched
    item.scheduleTime = formatLocalDateTime(sched)
    item.scheduledPending = sched > nowMs
  }
  if (row.assignment_session_id) item.sessionId = String(row.assignment_session_id)
  if (row.end_reason) item.endReason = String(row.end_reason)
  if (row.last_error) item.lastError = clipText(row.last_error, 180)
  if (meta.mode === 'acp' || meta.acpAgent) {
    item.executor = {
      mode: 'acp',
      acpAgent: String(meta.acpAgent || ''),
      ...(meta.acpModel ? { acpModel: String(meta.acpModel) } : {}),
      ...(meta.acpEffort ? { acpEffort: String(meta.acpEffort) } : {})
    }
  } else if (meta.modelProvider || meta.modelId) {
    item.executor = {
      mode: 'native',
      ...(meta.modelProvider ? { modelProvider: String(meta.modelProvider) } : {}),
      ...(meta.modelId ? { modelId: String(meta.modelId) } : {})
    }
  }
  return item
}

function resolveTaskMatch(db, { taskId = '', query = '', includeCompleted = true } = {}) {
  const tid = String(taskId || '').trim()
  const q = String(query || '').trim()
  const stateClause = includeCompleted ? '' : "AND t.state NOT IN ('done','completed','archived','cancelled')"
  const baseSql = `
    SELECT t.*, p.title AS project_title, p.workspace_id AS project_workspace_id
    FROM tasks t
    LEFT JOIN projects p ON p.project_id = t.project_id
    WHERE COALESCE(t.deleted_at, 0) = 0 ${stateClause}
  `

  if (tid) {
    const exact = db.prepare(`${baseSql} AND (t.task_id = ? OR t.legacy_card_id = ?) LIMIT 1`).get(tid, tid)
    if (exact) return { row: exact, candidates: [] }
    if (tid.length >= 4) {
      const pref = db.prepare(`${baseSql} AND t.task_id LIKE ? ORDER BY t.updated_at DESC LIMIT 6`).all(`${tid}%`)
      if (pref.length === 1) return { row: pref[0], candidates: [] }
      if (pref.length > 1) return { row: null, candidates: pref }
    }
  }

  if (q) {
    const rows = db.prepare(`${baseSql} ORDER BY t.updated_at DESC LIMIT 120`).all()
    const low = q.toLowerCase()
    const tokens = low.split(/\s+/).filter(Boolean)
    const scored = []
    for (const r of rows) {
      const hay = `${r.title || ''} ${r.project_title || ''} ${r.note || ''} ${r.task_id || ''}`.toLowerCase()
      if (hay.includes(low)) {
        scored.push({ score: 100, row: r })
        continue
      }
      const hit = tokens.reduce((acc, tok) => acc + (hay.includes(tok) ? 1 : 0), 0)
      if (hit > 0) scored.push({ score: hit, row: r })
    }
    scored.sort((a, b) => (b.score - a.score) || ((b.row.updated_at || 0) - (a.row.updated_at || 0)))
    if (scored.length === 1) return { row: scored[0].row, candidates: [] }
    if (scored.length > 1) {
      // 若唯一高分精确命中且明显领先次优，直接选中；否则返回候选列表让模型澄清
      if (scored[0].score === 100 && scored[1].score < 100) return { row: scored[0].row, candidates: [] }
      return { row: null, candidates: scored.slice(0, 5).map((s) => s.row) }
    }
  }

  return { row: null, candidates: [] }
}

/**
 * 为 AI 娘中枢对话构建 5 个专属 Cockpit 轻量工具：
 * 1. cockpit_overview：全局看板态势（运行中/等待中/定时/排队/待办/近期完成失败 + 待落卡与待审批计数）
 * 2. cockpit_task_detail：单张任务详情（需求原文、最新汇报/摘要、报错、事件、绑定会话）
 * 3. cockpit_pending_inbox：微信/企微/直投待确认落卡队列（ingress_pending）
 * 4. cockpit_workspace_sessions：指定工作区近期活跃会话列表（供「追入已有会话」精准填 targetSessionId）
 * 5. cockpit_task_action：对已有任务执行受控操作（reschedule 改定时 / start_now 立刻启动 / cancel 停止 / delete 删废卡）
 */
export function buildJarvisCockpitTools({ db = null, workspaces = [], launchTask = null, now = () => Date.now() } = {}) {
  if (!db) return []

  const overviewTool = {
    name: 'cockpit_overview',
    description:
      '查询 DSH 中枢看板全局态势：当前运行中、等待回复、已定时（含触发时间）、排队中、待办数量、近期完成/失败任务，以及待确认落卡数与待回答问题数。用户问「现在哪些任务在跑 / 做完了没 / 今天有哪些定时 / 还有啥等我处理」时调用。',
    parameters: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          description: '可选：按工作区 ID 或工作区名称过滤，留空查全部工作区'
        },
        limit: {
          type: 'integer',
          description: '每类最多返回条数，默认 8，最大 20'
        }
      }
    },
    async execute(args) {
      const nowMs = now()
      const maxPer = Math.max(1, Math.min(20, Number(args?.limit) || 8))
      const wsFilter = String(args?.workspaceId || '').trim().toLowerCase()
      const rows = db.prepare(`
        SELECT t.*, p.title AS project_title, p.workspace_id AS project_workspace_id
        FROM tasks t
        LEFT JOIN projects p ON p.project_id = t.project_id
        WHERE COALESCE(t.deleted_at, 0) = 0
        ORDER BY t.updated_at DESC
        LIMIT 200
      `).all()

      const filtered = wsFilter
        ? rows.filter((r) => {
            const hay = `${r.workspace_id || ''} ${r.project_workspace_id || ''} ${r.project_title || ''}`.toLowerCase()
            return hay.includes(wsFilter)
          })
        : rows

      const running = []
      const waiting = []
      const scheduled = []
      const queued = []
      const todo = []
      const recentDone = []
      const recentFailed = []

      for (const r of filtered) {
        const st = String(r.state || '')
        const sched = Number(r.schedule_at) || 0
        const item = summarizeTaskRow(r, nowMs)
        if (st === 'running') running.push(item)
        else if (st === 'waiting') waiting.push(item)
        else if (sched > nowMs && (st === 'todo' || st === 'queued')) scheduled.push(item)
        else if (st === 'queued' && r.end_reason !== 'stopped') queued.push(item)
        else if (st === 'todo' || (st === 'queued' && r.end_reason === 'stopped')) todo.push(item)
        else if (st === 'failed') recentFailed.push(item)
        else if (st === 'done' || st === 'completed' || st === 'verified') recentDone.push(item)
      }

      scheduled.sort((a, b) => (a.scheduleAt || 0) - (b.scheduleAt || 0))

      let pendingInboxCount = 0
      try {
        const pRow = db.prepare("SELECT COUNT(*) AS cnt FROM ingress_pending WHERE status = 'pending'").get()
        pendingInboxCount = Number(pRow?.cnt || 0)
      } catch { /* optional table */ }

      let openQuestionCount = 0
      try {
        const qRow = db.prepare("SELECT COUNT(*) AS cnt FROM task_questions WHERE status = 'open'").get()
        openQuestionCount = Number(qRow?.cnt || 0)
      } catch { /* optional table */ }

      return {
        ok: true,
        now: formatLocalDateTime(nowMs),
        counts: {
          running: running.length,
          waiting: waiting.length,
          scheduled: scheduled.length,
          queued: queued.length,
          todo: todo.length,
          pendingInbox: pendingInboxCount,
          openQuestions: openQuestionCount
        },
        running: running.slice(0, maxPer),
        waiting: waiting.slice(0, maxPer),
        scheduled: scheduled.slice(0, maxPer),
        queued: queued.slice(0, maxPer),
        todo: todo.slice(0, Math.min(maxPer, 8)),
        recentDone: recentDone.slice(0, maxPer),
        recentFailed: recentFailed.slice(0, maxPer)
      }
    }
  }

  const taskDetailTool = {
    name: 'cockpit_task_detail',
    description:
      '查看某张任务的详细信息：最新需求原文、执行器/模型配置、定时时间、最新阶段/结果汇报、报错信息与绑定会话 ID。用户问某任务卡在哪、结果是什么、细节如何时调用。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务完整 ID 或前 4~8 位前缀' },
        query: { type: 'string', description: '按任务标题或工作区关键词模糊查找' }
      }
    },
    async execute(args) {
      const nowMs = now()
      const { row, candidates } = resolveTaskMatch(db, {
        taskId: args?.taskId,
        query: args?.query,
        includeCompleted: true
      })
      if (!row) {
        return {
          ok: false,
          error: candidates.length ? '匹配到多张相似任务，请提供更精确的 taskId 或关键词' : '未找到匹配的任务',
          candidates: candidates.map((c) => summarizeTaskRow(c, nowMs))
        }
      }

      const task = summarizeTaskRow(row, nowMs)
      if (row.note) task.note = clipText(row.note, 300)

      let requirements = []
      try {
        requirements = db.prepare(
          'SELECT version, kind, text, created_at FROM requirements WHERE task_id = ? ORDER BY version DESC LIMIT 3'
        ).all(row.task_id).map((r) => ({
          version: r.version,
          kind: r.kind,
          text: clipText(r.text, 500),
          at: formatLocalDateTime(r.created_at)
        }))
      } catch { /* ignore */ }

      let reports = []
      try {
        reports = db.prepare(
          'SELECT report_type, summary, detail, created_at FROM assignment_reports WHERE task_id = ? ORDER BY created_at DESC LIMIT 3'
        ).all(row.task_id).map((r) => ({
          type: r.report_type || '',
          summary: clipText(r.summary || r.detail || '', 400),
          at: formatLocalDateTime(r.created_at)
        }))
      } catch { /* ignore */ }

      let recentEvents = []
      try {
        recentEvents = db.prepare(
          'SELECT kind, actor, at FROM task_events WHERE task_id = ? ORDER BY rowid DESC LIMIT 6'
        ).all(row.task_id).map((e) => ({
          kind: e.kind,
          actor: e.actor || '',
          at: formatLocalDateTime(e.at)
        }))
      } catch { /* ignore */ }

      return { ok: true, task, requirements, reports, recentEvents }
    }
  }

  const pendingInboxTool = {
    name: 'cockpit_pending_inbox',
    description:
      '查询微信、企微或直投中尚未确认落卡的待处理队列（ingress_pending），返回发送人、原文摘要、原因和候选工作区。用户问「微信谁发新需求了 / 有没有待确认落卡」时调用。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', description: '最多返回条数，默认 10，最大 25' }
      }
    },
    async execute(args) {
      const limit = Math.max(1, Math.min(25, Number(args?.limit) || 10))
      try {
        const rows = db.prepare(`
          SELECT pending_id, source, sender, text, reason, candidates, created_at
          FROM ingress_pending
          WHERE status = 'pending'
          ORDER BY created_at DESC
          LIMIT ?
        `).all(limit)
        const items = rows.map((r) => {
          const cands = parseJsonSafe(r.candidates, [])
          return {
            pendingId: r.pending_id,
            source: String(r.source || ''),
            sender: String(r.sender || ''),
            text: clipText(r.text, 220),
            reason: String(r.reason || ''),
            createdTime: formatLocalDateTime(r.created_at),
            candidates: Array.isArray(cands)
              ? cands.slice(0, 3).map((c) => ({
                  workspaceId: String(c.workspaceId || ''),
                  title: String(c.title || '')
                }))
              : []
          }
        })
        return { ok: true, count: items.length, items }
      } catch (err) {
        return { ok: true, count: 0, items: [], note: String((err && err.message) || err) }
      }
    }
  }

  const workspaceSessionsTool = {
    name: 'cockpit_workspace_sessions',
    description:
      '查询指定工作区最近活跃的会话列表（sessionId + 会话标题 + 状态）。当用户要求「追入已有会话 / 继续刚才那个会话」或查看某工作区近期有哪些会话时调用，拿到准确 sessionId 后填入 draft.targetSessionId。',
    parameters: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: '工作区 ID 或工作区名称/关键词' },
        limit: { type: 'integer', description: '最多返回会话数，默认 8，最大 20' }
      },
      required: ['workspaceId']
    },
    async execute(args) {
      const q = String(args?.workspaceId || '').trim()
      const limit = Math.max(1, Math.min(20, Number(args?.limit) || 8))
      if (!q) return { ok: false, error: '请提供工作区 ID 或名称' }

      const low = q.toLowerCase()
      const wsList = Array.isArray(workspaces) ? workspaces : []
      let hitWs =
        wsList.find((w) => w && (w.workspaceId === q || w.projectId === q)) ||
        wsList.find((w) => w && (String(w.title || '').toLowerCase() === low || String(w.folder || '').toLowerCase() === low)) ||
        wsList.find((w) => w && (String(w.title || '').toLowerCase().includes(low) || String(w.folder || '').toLowerCase().includes(low)))

      if (!hitWs) {
        try {
          const pRows = db.prepare("SELECT project_id, workspace_id, title FROM projects WHERE state = 'active'").all()
          const pHit = pRows.find((p) =>
            p.workspace_id === q || p.project_id === q || String(p.title || '').toLowerCase().includes(low)
          )
          if (pHit) hitWs = { workspaceId: pHit.workspace_id, projectId: pHit.project_id, title: pHit.title }
        } catch { /* ignore */ }
      }

      if (!hitWs) {
        return { ok: false, error: `未找到工作区：${q}`, sessions: [] }
      }

      const sessions = []
      const seen = new Set()
      const push = (sid, title, state, updatedAt) => {
        const s = String(sid || '').trim()
        if (!s || seen.has(s)) return
        seen.add(s)
        sessions.push({
          sessionId: s,
          title: clipText(title || s, 100),
          state: String(state || ''),
          updatedAt: Number(updatedAt || 0),
          updatedTime: formatLocalDateTime(updatedAt)
        })
      }

      try {
        const rows = db.prepare(`
          SELECT t.assignment_session_id, t.title, t.state, t.updated_at
          FROM tasks t
          LEFT JOIN projects p ON p.project_id = t.project_id
          WHERE COALESCE(t.deleted_at, 0) = 0
            AND t.assignment_session_id IS NOT NULL AND t.assignment_session_id <> ''
            AND (t.workspace_id = ? OR p.workspace_id = ?)
          ORDER BY t.updated_at DESC
          LIMIT 60
        `).all(hitWs.workspaceId, hitWs.workspaceId)
        for (const r of rows) push(r.assignment_session_id, r.title, r.state, r.updated_at)
      } catch { /* ignore */ }

      try {
        const aRows = db.prepare(`
          SELECT a.session_id, t.title, a.status, COALESCE(a.ended_at, a.started_at, t.updated_at) AS ts
          FROM assignments a
          JOIN tasks t ON t.task_id = a.task_id
          LEFT JOIN projects p ON p.project_id = t.project_id
          WHERE COALESCE(t.deleted_at, 0) = 0
            AND a.session_id IS NOT NULL AND a.session_id <> ''
            AND (t.workspace_id = ? OR p.workspace_id = ?)
          ORDER BY ts DESC
          LIMIT 40
        `).all(hitWs.workspaceId, hitWs.workspaceId)
        for (const r of aRows) push(r.session_id, r.title, r.status, r.ts)
      } catch { /* ignore */ }

      sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      return {
        ok: true,
        workspaceId: hitWs.workspaceId,
        workspaceTitle: String(hitWs.title || hitWs.workspaceId),
        sessions: sessions.slice(0, limit)
      }
    }
  }

  const taskActionTool = {
    name: 'cockpit_task_action',
    description:
      '对看板中【已有任务】执行受控操作：reschedule（修改定时触发时间）、start_now（将待办或定时任务立刻启动执行）、cancel（停止/取消运行或排队中的任务）、delete（删除废卡：未运行过的待办/定时卡真删，已运行过的软删可恢复）。严禁用于新建任务（新建任务一律走 draft 派单确认卡）。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['reschedule', 'start_now', 'cancel', 'delete'],
          description: '要执行的动作：reschedule | start_now | cancel | delete'
        },
        taskId: { type: 'string', description: '目标任务 ID 或前 4~8 位前缀（优先提供）' },
        query: { type: 'string', description: '若无 taskId，可按标题关键词匹配唯一任务' },
        scheduleAt: {
          type: 'string',
          description: '仅 action=reschedule 时必填：目标本地时间字符串 YYYY-MM-DD HH:mm 或未来毫秒时间戳'
        },
        reason: { type: 'string', description: '可选：操作说明/原因' }
      },
      required: ['action']
    },
    async execute(args) {
      const nowMs = now()
      const action = String(args?.action || '').trim().toLowerCase()
      if (!['reschedule', 'start_now', 'cancel', 'delete'].includes(action)) {
        return { ok: false, error: `不支持的操作类型：${action}` }
      }
      const { row, candidates } = resolveTaskMatch(db, {
        taskId: args?.taskId,
        query: args?.query,
        includeCompleted: action === 'delete'
      })
      if (!row) {
        return {
          ok: false,
          error: candidates.length ? '匹配到多张任务，请先确认具体 taskId 再执行操作' : '未找到目标任务',
          candidates: candidates.map((c) => summarizeTaskRow(c, nowMs))
        }
      }

      const taskId = row.task_id
      const reason = String(args?.reason || '').trim().slice(0, 200) || undefined
      try {
        if (action === 'reschedule') {
          const schedMs = parseScheduleAtValue(args?.scheduleAt, nowMs)
          if (!schedMs) {
            return { ok: false, error: 'scheduleAt 必须是晚于当前时间的合法日期时间（例如 YYYY-MM-DD HH:mm）' }
          }
          const updated = ledger.updateTaskMeta(db, {
            taskId,
            scheduleAt: schedMs,
            actor: 'jarvis-chat',
            now: nowMs
          })
          return {
            ok: true,
            action,
            taskId,
            title: updated.task.title,
            state: updated.task.state,
            scheduleAt: schedMs,
            scheduleTime: formatLocalDateTime(schedMs)
          }
        }

        if (action === 'start_now') {
          const enq = ledger.enqueueTask(db, {
            taskId,
            scheduleAt: 0,
            actor: 'jarvis-chat',
            now: nowMs
          })
          let launch = null
          if (typeof launchTask === 'function') {
            try {
              const launched = await launchTask({ taskId, source: 'jarvis-chat' })
              launch = launched && launched.ok
                ? { ok: true, sessionId: launched.sessionId || '' }
                : { ok: false, error: String((launched && launched.error) || '启动失败') }
            } catch (err) {
              launch = { ok: false, error: String((err && err.message) || err) }
            }
          }
          return {
            ok: true,
            action,
            taskId,
            title: enq.task.title,
            state: enq.task.state,
            launch
          }
        }

        if (action === 'cancel') {
          const cancelled = ledger.cancelTask(db, {
            taskId,
            actor: 'jarvis-chat',
            reason: reason || '由 AI 娘中枢对话取消',
            now: nowMs
          })
          return {
            ok: true,
            action,
            taskId,
            title: cancelled.task.title,
            state: cancelled.task.state,
            endReason: cancelled.task.endReason || 'stopped'
          }
        }

        if (action === 'delete') {
          const del = ledger.deleteTask(db, {
            taskId,
            actor: 'jarvis-chat',
            reason: reason || '由 AI 娘中枢对话删除',
            now: nowMs
          })
          return {
            ok: true,
            action,
            taskId,
            title: row.title,
            hardDeleted: Boolean(del.hardDeleted),
            deleted: true
          }
        }
      } catch (err) {
        return { ok: false, action, taskId, error: String((err && err.message) || err) }
      }
      return { ok: false, error: '未执行任何操作' }
    }
  }

  return [overviewTool, taskDetailTool, pendingInboxTool, workspaceSessionsTool, taskActionTool]
}
