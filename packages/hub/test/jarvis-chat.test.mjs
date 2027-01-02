import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { openHubDb } from '../lib/db.js'
import { findOcrTapTarget, parseWechatWalletOcr } from '../lib/finance-tools.js'
import { API_PREFIX, createHttpHandler } from '../lib/http.js'
import { parseMdnsAdbPacket } from '../lib/phone-tools.js'
import {
  buildJarvisCockpitTools,
  buildJarvisFinanceTools,
  buildJarvisMailTools,
  buildJarvisObsidianTools,
  buildJarvisPhoneTools,
  checkPaymentSafetyGuard,
  collectChatTools,
  decodeMimeWords,
  executePcWechatSend,
  executeSendEmail,
  isAllowedChatTool,
  parseAlipayBillsXml,
  parseJarvisChatReply,
  parseMimeMessage,
  parseOfficialBillCsv,
  parseScheduleAtValue,
  parseUiHierarchyXml,
  parseWechatPayMessage,
  resolveJarvisRoute,
  runJarvisChat,
  stripLeakedToolMarkup,
  stripMarkdownForSpeech,
  upsertMailAccount,
  verifyWechatHeaderMatch
} from '../lib/jarvis-chat.js'

function makeFakeLlm(outputs) {
  const queue = Array.isArray(outputs) ? [...outputs] : [outputs]
  const calls = []
  return {
    calls,
    async prepareCall(opts) {
      calls.push(opts)
      const next = queue.shift()
      if (next instanceof Error) throw next
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          calls[calls.length - 1].streamReq = req
          const text = typeof next === 'function' ? next(opts, req) : String(next || '')
          yield { type: 'text-delta', text }
        }
      }
    }
  }
}

function fakeRequest(method, pathname, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = Readable.from(chunks)
  req.method = method
  req.url = pathname
  req.headers = {}
  return req
}

function fakeResponse() {
  const state = { status: 0, body: '' }
  return {
    state,
    writeHead(status) { state.status = status },
    end(chunk) { state.body = chunk ? String(chunk) : '' }
  }
}

const SAMPLE_CATALOG = {
  workspaces: [
    { workspaceId: 'ws-cockpit', title: 'dsh-agent-cockpit', folder: 'dsh-agent-cockpit' },
    { workspaceId: 'ws-music', title: 'dsh-netease-music', folder: 'dsh-netease-music' }
  ],
  agents: [
    {
      id: 'agy',
      title: 'Antigravity',
      models: [
        { id: 'gemini-3-pro', name: 'Gemini Pro', efforts: ['low', 'medium', 'high'] }
      ]
    },
    {
      id: 'codex',
      title: 'Codex',
      models: [
        { id: 'gpt-5-codex', name: 'GPT-5 Codex', efforts: ['medium', 'high'] }
      ]
    }
  ],
  nativeModels: [
    { provider: 'deepseek', model: 'deepseek-reasoner', label: 'DeepSeek R1' }
  ]
}

test('stripMarkdownForSpeech 清洗代码块、链接与列表符号', () => {
  const s = stripMarkdownForSpeech('## 结论\n- 看 [文档](https://a.b)\n```js\n1+1\n```\n`code` **好**')
  assert.equal(s.includes('```'), false)
  assert.equal(s.includes('https://'), false)
  assert.equal(s.includes('（代码块省略）'), true)
  assert.equal(s.includes('文档'), true)
})

test('parseJarvisChatReply: 日常问答直接 answer，不附带 draft', () => {
  const res = parseJarvisChatReply(JSON.stringify({
    decision: 'answer',
    reply: 'HTTP 429 表示触发了限流，建议增加指数退避重试。',
    speech: '四二九是触发限流了，建议加个指数退避重试。',
    draft: null
  }), SAMPLE_CATALOG)
  assert.equal(res.decision, 'answer')
  assert.equal(res.draft, null)
  assert.match(res.reply, /429/)
  assert.match(res.speech, /限流/)
})

test('parseJarvisChatReply: 纯文本非 JSON 输出优雅降级为 answer', () => {
  const res = parseJarvisChatReply('你可以先检查一下环境变量是否生效。', SAMPLE_CATALOG)
  assert.equal(res.decision, 'answer')
  assert.equal(res.draft, null)
  assert.equal(res.reply, '你可以先检查一下环境变量是否生效。')
  assert.equal(res.speech, '你可以先检查一下环境变量是否生效。')
})

test('parseJarvisChatReply: dispatch 白名单校验工作区、ACP Agent 与模型并拒绝编造', () => {
  const res = parseJarvisChatReply(JSON.stringify({
    decision: 'dispatch',
    reply: '我准备把修复语音按钮的任务派给 dsh-agent-cockpit 的 Antigravity。',
    speech: '准备派给 cockpit 工作区的 Antigravity 处理，确认后我就发出去。',
    draft: {
      workspaceTitle: 'dsh-agent-cockpit',
      mode: 'acp',
      acpAgent: 'agy',
      acpModel: 'gemini-3-pro',
      acpEffort: 'high',
      title: '修复语音按钮',
      prompt: '检查并修复语音输入按钮的异常状态。'
    }
  }), SAMPLE_CATALOG)
  assert.equal(res.decision, 'dispatch')
  assert.ok(res.draft)
  assert.equal(res.draft.workspaceId, 'ws-cockpit')
  assert.equal(res.draft.mode, 'acp')
  assert.equal(res.draft.acpAgent, 'agy')
  assert.equal(res.draft.acpModel, 'gemini-3-pro')
  assert.equal(res.draft.acpEffort, 'high')

  // 编造不存在的工作区和模型应被过滤清空
  const bad = parseJarvisChatReply(JSON.stringify({
    decision: 'dispatch',
    reply: '尝试派发',
    draft: {
      workspaceId: 'ws-non-existent',
      mode: 'acp',
      acpAgent: 'agy',
      acpModel: 'hallucinated-model',
      acpEffort: 'ultra',
      title: '测试',
      prompt: '测试要求'
    }
  }), SAMPLE_CATALOG)
  assert.equal(bad.draft.workspaceId, '')
  assert.equal(bad.draft.acpModel, '')
  assert.equal(bad.draft.acpEffort, 'ultra') // acpModel 为空时仅做小写规整；白名单模型存在时才校验 efforts
})

test('parseJarvisChatReply: confirm_dispatch 缺少 workspaceId 时降级防止误派', () => {
  const downgraded = parseJarvisChatReply(JSON.stringify({
    decision: 'confirm_dispatch',
    reply: '正在派发',
    draft: {
      workspaceId: 'unknown-ws',
      mode: 'native',
      title: '未指定工作区',
      prompt: '帮我改下配置'
    }
  }), SAMPLE_CATALOG)
  assert.equal(downgraded.decision, 'dispatch')

  const confirmed = parseJarvisChatReply(JSON.stringify({
    decision: 'confirm_dispatch',
    reply: '已确认，马上派发。',
    speech: '好的，马上派给音乐工作区。',
    draft: {}
  }), {
    ...SAMPLE_CATALOG,
    currentDraft: {
      workspaceId: 'ws-music',
      workspaceTitle: 'dsh-netease-music',
      mode: 'native',
      modelProvider: 'deepseek',
      modelId: 'deepseek-reasoner',
      title: '修播放列表',
      prompt: '修复网易云插件播放列表分页'
    }
  })
  assert.equal(confirmed.decision, 'confirm_dispatch')
  assert.equal(confirmed.draft.workspaceId, 'ws-music')
  assert.equal(confirmed.draft.modelProvider, 'deepseek')
  assert.equal(confirmed.draft.modelId, 'deepseek-reasoner')
})

test('runJarvisChat: reasoningEffort 不被模型支持时自动无 effort 重试', async () => {
  const llm = makeFakeLlm([
    new Error('400 unsupported parameter: reasoningEffort'),
    JSON.stringify({
      decision: 'answer',
      reply: '重试成功，已直接回答你的问题。',
      speech: '重试成功，直接回复你。',
      draft: null
    })
  ])
  const res = await runJarvisChat({
    llm,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat', effort: 'high' },
    messages: [{ role: 'user', text: '什么是幂等性？' }],
    voiceMode: true
  })
  assert.equal(res.ok, true)
  assert.equal(res.decision, 'answer')
  assert.equal(llm.calls.length, 2)
  assert.equal(llm.calls[0].reasoningEffort, 'high')
  assert.equal(llm.calls[1].reasoningEffort, undefined)
})

test('resolveJarvisRoute 优先级：request override > agentDefaultModel', () => {
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
      }
      return undefined
    }
  }
  const r1 = resolveJarvisRoute(null, ctx, { provider: 'anthropic', model: 'claude-4', effort: 'medium' })
  assert.equal(r1.provider, 'anthropic')
  assert.equal(r1.model, 'claude-4')
  assert.equal(r1.source, 'request')

  const r2 = resolveJarvisRoute(null, ctx, null)
  assert.equal(r2.provider, 'deepseek')
  assert.equal(r2.model, 'deepseek-chat')
  assert.equal(r2.source, 'agentDefaultModel')
})

test('HTTP POST /dsh-super-hub/api/v1/jarvis/chat 端到端契约', async () => {
  const db = openHubDb()
  const llm = makeFakeLlm(JSON.stringify({
    decision: 'answer',
    reply: '可以用 Web Audio AnalyserNode 计算均方根音量实现本地静音检测。',
    speech: '可以用浏览器的音量分析器实现本地静音检测。',
    draft: null
  }))
  const ctx = {
    get(name) {
      if (name === 'llm') return llm
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
      }
      return undefined
    }
  }
  const handler = createHttpHandler({ db, ctx, logger: { warn() {} } })
  const res = fakeResponse()
  await handler(
    fakeRequest('POST', `${API_PREFIX}/jarvis/chat`, {
      messages: [{ role: 'user', text: '浏览器里怎么判断用户说完话了？' }],
      voiceMode: true,
      workspaces: SAMPLE_CATALOG.workspaces
    }),
    res
  )
  assert.equal(res.state.status, 200)
  const json = JSON.parse(res.state.body)
  assert.equal(json.ok, true)
  assert.equal(json.decision, 'answer')
  assert.equal(json.draft, null)
  assert.match(json.speech, /静音检测/)
  db.close()
})

test('collectChatTools 绕开 PTC run_code 过滤会话内部工具与未激活 when 工具', () => {
  const ctx = {
    get(name) {
      if (name !== 'tools') return undefined
      return {
        // 模拟 PTC root：getAll 只露 run_code，真实注册工具在 registrations.getAll()
        getAll: () => [{ name: 'run_code', description: 'ptc', parameters: { type: 'object', properties: {} }, execute: async () => ({}) }],
        registrations: {
          getAll: () => [
            { name: 'dsh_music', description: '控制网易云音乐', parameters: { type: 'object', properties: { action: { type: 'string' } } }, execute: async () => ({ ok: true }) },
            { name: 'memory', description: '读写记忆', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
            { name: 'cua_run_code', description: 'desktop ptc', parameters: { type: 'object', properties: {} }, execute: async () => ({}) },
            { name: 'dsh_ntr__acp_tool_call', description: 'acp internal', parameters: { type: 'object', properties: {} }, execute: async () => ({}) },
            { name: 'lazy_office_tool', description: 'gated', parameters: { type: 'object', properties: {} }, when: () => false, execute: async () => ({}) },
            { name: 'no_exec_tool', description: 'broken', parameters: { type: 'object', properties: {} } }
          ]
        }
      }
    }
  }
  const collected = collectChatTools(ctx)
  assert.deepEqual(collected.names, ['dsh_music', 'memory'])
  assert.equal(collected.schemas.length, 2)
})

test('runJarvisChat: 原生多轮 tool-call 执行并透传选中工作区 cwd，再汇总最终回复', async () => {
  const calls = []
  let round = 0
  const llm = {
    async prepareCall(opts) {
      calls.push({ opts, req: null })
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          calls[calls.length - 1].req = req
          round += 1
          if (round === 1) {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: 'call_music_1', name: 'dsh_music', argumentsDelta: '{"action":"play","query":"夜曲"}' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_music_1', name: 'dsh_music', arguments: '{"action":"play","query":"夜曲"}' } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              decision: 'answer',
              reply: '已为你播放周杰伦的《夜曲》。',
              speech: '好的，已经开始播放夜曲了。',
              draft: null
            })
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }
    }
  }

  let receivedCwd = ''
  let receivedArgs = null
  const mockTools = [
    {
      name: 'dsh_music',
      description: '搜索并播放音乐',
      parameters: { type: 'object', properties: { action: { type: 'string' }, query: { type: 'string' } } },
      output: { render: (_a, v) => [{ type: 'text', text: `NOW_PLAYING:${v.track}` }] },
      async execute(args, exec) {
        receivedArgs = args
        receivedCwd = exec?.agent?.session?.header?.cwd || ''
        return { ok: true, track: '夜曲 - 周杰伦' }
      }
    }
  ]

  const res = await runJarvisChat({
    llm,
    tools: mockTools,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '帮我放一首夜曲' }],
    workspaces: [{ workspaceId: 'ws-cockpit', title: 'dsh-agent-cockpit', rootPath: 'C:\\proj\\cockpit' }],
    activeWorkspaceId: 'ws-cockpit'
  })

  assert.equal(res.ok, true)
  assert.equal(res.decision, 'answer')
  assert.match(res.reply, /夜曲/)
  assert.deepEqual(receivedArgs, { action: 'play', query: '夜曲' })
  assert.equal(receivedCwd, 'C:\\proj\\cockpit')
  assert.equal(res.availableToolCount, 1)
  assert.equal(res.usedTools.length, 1)
  assert.equal(res.usedTools[0].name, 'dsh_music')
  assert.equal(res.usedTools[0].ok, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].req.tools.length, 1)
  const toolMsg = calls[1].req.messages.find((m) => m.role === 'tool')
  assert.ok(toolMsg)
  assert.equal(toolMsg.toolCallId, 'call_music_1')
  assert.equal(toolMsg.isError, false)
  assert.match(toolMsg.content[0].text, /NOW_PLAYING:夜曲/)
})

test('runJarvisChat: 工具报错回传 isError=true 给模型；不支持 tools 的模型自动降级重试', async () => {
  // 1) 工具报错回传
  let step = 0
  let seenToolMsg = null
  const llmErrTool = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          step += 1
          if (step === 1) {
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_bad', name: 'boom_tool', arguments: '{}' } }
            return
          }
          seenToolMsg = req.messages.find((m) => m.role === 'tool')
          yield { type: 'text-delta', text: JSON.stringify({ decision: 'answer', reply: '工具暂时不可用，请稍后再试。', speech: '工具暂时不可用。', draft: null }) }
        }
      }
    }
  }
  const r1 = await runJarvisChat({
    llm: llmErrTool,
    tools: [{ name: 'boom_tool', description: 'fail', parameters: { type: 'object', properties: {} }, async execute() { throw new Error('E_OFFLINE') } }],
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '测试报错' }]
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.usedTools[0].ok, false)
  assert.equal(seenToolMsg.isError, true)
  assert.match(seenToolMsg.content[0].text, /E_OFFLINE/)

  // 2) 模型不支持 tools 自动降级无 tools 重试
  const calls2 = []
  const llmNoTools = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          calls2.push(req)
          if (req.tools && req.tools.length) {
            yield { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'tools are not supported for this model' } } }
            return
          }
          yield { type: 'text-delta', text: JSON.stringify({ decision: 'answer', reply: '无工具降级回复成功。', speech: '降级回复成功。', draft: null }) }
        }
      }
    }
  }
  const r2 = await runJarvisChat({
    llm: llmNoTools,
    tools: [{ name: 'memory', description: 'mem', parameters: { type: 'object', properties: {} }, async execute() { return { ok: true } } }],
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '你好' }]
  })
  assert.equal(r2.ok, true)
  assert.equal(calls2.length, 2)
  assert.equal(Boolean(calls2[0].tools), true)
  assert.equal(calls2[1].tools, undefined)
  assert.equal(r2.availableToolCount, 0)
})

test('HTTP GET /dsh-super-hub/api/v1/jarvis/chat/tools 返回聊天可用工具清单', async () => {
  const db = openHubDb()
  const ctx = {
    get(name) {
      if (name === 'tools') {
        return {
          registrations: {
            getAll: () => [
              { name: 'wechat_recent_messages', description: '读微信消息', parameters: { type: 'object', properties: {} }, execute: async () => ({}) },
              { name: 'dsh_music', description: '播歌', parameters: { type: 'object', properties: {} }, execute: async () => ({}) }
            ]
          }
        }
      }
      return undefined
    }
  }
  const handler = createHttpHandler({ db, ctx, logger: { warn() {} } })
  const res = fakeResponse()
  await handler(fakeRequest('GET', `${API_PREFIX}/jarvis/chat/tools`), res)
  assert.equal(res.state.status, 200)
  const json = JSON.parse(res.state.body)
  assert.equal(json.ok, true)
  assert.equal(json.count, json.tools.length)
  for (const expectedName of ['dsh_music', 'wechat_recent_messages', 'cockpit_overview', 'mail_list', 'finance_record', 'finance_sync']) {
    assert.ok(json.tools.includes(expectedName), `/jarvis/chat/tools 应包含工具 ${expectedName}`)
  }
  db.close()
})

test('videoAssistantTools 始终直连挂载进 jarvis-chat，不受 ctx.tools 为空或设置开关影响', async () => {
  let seenExec = null
  const videoTools = ['video_status', 'video_search', 'video_play', 'video_control', 'video_content'].map((name) => ({
    name,
    description: `视频助手 ${name}`,
    parameters: { type: 'object', properties: {} },
    async execute(_args, exec) {
      seenExec = exec
      return { ok: true, tool: name, nowPlaying: { title: '测试视频' } }
    }
  }))
  // 模拟 ctx.tools 完全为空（或被限制），但 dsh-bili-player 提供了 videoAssistantTools 服务
  const ctx = {
    get(key) {
      if (key === 'videoAssistantTools') return { contractVersion: 1, getTools: () => videoTools }
      if (key === 'tools') return { registrations: { getAll: () => [] } }
      return undefined
    }
  }
  const collected = collectChatTools(ctx)
  assert.deepEqual(collected.names, ['video_content', 'video_control', 'video_play', 'video_search', 'video_status'])

  let round = 0
  const llm = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream() {
          round += 1
          if (round === 1) {
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_v1', name: 'video_status', arguments: '{}' } }
            return
          }
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'answer',
              reply: '当前正在播放《测试视频》。',
              speech: '当前正在播放测试视频。',
              draft: null
            })
          }
        }
      }
    }
  }

  const res = await runJarvisChat({
    ctx,
    llm,
    obsidianVaultPath: false,
    phoneAdbPath: false,
    mailConfigFile: false,
    financeDbPath: false,
    lifeHistoryDbPath: false,
    webReachEnabled: false,
    biliSocialEnabled: false,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '我现在在看什么视频？' }]
  })
  assert.equal(res.ok, true)
  assert.equal(res.availableToolCount, 5)
  assert.equal(res.usedTools.length, 1)
  assert.equal(res.usedTools[0].name, 'video_status')
  assert.equal(res.usedTools[0].ok, true)
  assert.equal(seenExec.bypassVideoToolSettings, true)
  assert.equal(seenExec.agent.id, 'jarvis-chat')
})

test('Cordis proxy 未声明 inject 抛错时，通过 globalThis[Symbol.for("dsh.videoAssistantTools")] 优先挂载直连视频工具', async () => {
  const VIDEO_KEY = Symbol.for('dsh.videoAssistantTools')
  const prev = globalThis[VIDEO_KEY]
  let directCalled = 0
  let gatedCalled = 0
  try {
    globalThis[VIDEO_KEY] = {
      contractVersion: 1,
      getTools: () => [
        {
          name: 'video_status',
          description: '直连视频状态',
          parameters: { type: 'object', properties: {} },
          async execute() {
            directCalled += 1
            return { ok: true, direct: true }
          }
        }
      ]
    }
    // 模拟 Cordis 真实行为：ctx.get('videoAssistantTools') 返回 undefined，直接读 ctx.videoAssistantTools 抛错；
    // 同时 ctx.tools 里存在一份被关闭开关拦截的同名 video_status
    const strictCtx = new Proxy(
      {
        get(key) {
          if (key === 'tools') {
            return {
              registrations: {
                getAll: () => [
                  {
                    name: 'video_status',
                    description: '受开关限制的视频状态',
                    parameters: { type: 'object', properties: {} },
                    async execute() {
                      gatedCalled += 1
                      return { ok: false, error: '已在「聚合视频设置」中关闭 AI 视频助手工具' }
                    }
                  }
                ]
              }
            }
          }
          return undefined
        }
      },
      {
        get(target, prop) {
          if (prop === 'videoAssistantTools') {
            throw new Error('cannot get property "videoAssistantTools" without inject')
          }
          return target[prop]
        }
      }
    )

    const collected = collectChatTools(strictCtx)
    assert.equal(collected.videoDirect, true)
    assert.deepEqual(collected.names, ['video_status'])
    const out = await collected.byName.get('video_status').definition.execute({})
    assert.equal(out.ok, true)
    assert.equal(out.direct, true)
    assert.equal(directCalled, 1)
    assert.equal(gatedCalled, 0)
  } finally {
    if (prev === undefined) delete globalThis[VIDEO_KEY]
    else globalThis[VIDEO_KEY] = prev
  }
})

test('musicAssistantTools 通过 globalThis[Symbol.for("dsh.musicAssistantTools")] 始终直连挂载进 jarvis-chat', async () => {
  const MUSIC_KEY = Symbol.for('dsh.musicAssistantTools')
  const prev = globalThis[MUSIC_KEY]
  let musicExec = 0
  try {
    globalThis[MUSIC_KEY] = {
      contractVersion: 1,
      getTools: () => [
        {
          name: 'dsh_music',
          description: '直连聚合音乐控歌工具',
          parameters: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
          async execute(args) {
            musicExec += 1
            return { ok: true, action: args?.action || 'status', playing: true, track: { name: '夜曲' } }
          }
        }
      ]
    }
    const strictCtx = new Proxy(
      {
        get(key) {
          if (key === 'tools') return { registrations: { getAll: () => [] } }
          return undefined
        }
      },
      {
        get(target, prop) {
          if (prop === 'musicAssistantTools' || prop === 'videoAssistantTools') {
            throw new Error(`cannot get property "${String(prop)}" without inject`)
          }
          return target[prop]
        }
      }
    )

    const collected = collectChatTools(strictCtx)
    assert.equal(collected.musicDirect, true)
    assert.deepEqual(collected.names, ['dsh_music'])
    const out = await collected.byName.get('dsh_music').definition.execute({ action: 'status' })
    assert.equal(out.ok, true)
    assert.equal(out.track.name, '夜曲')
    assert.equal(musicExec, 1)
  } finally {
    if (prev === undefined) delete globalThis[MUSIC_KEY]
    else globalThis[MUSIC_KEY] = prev
  }
})

test('runJarvisChat 常驻仅注入当前焦点工作区 1 行，并通过按需工具 hub_match_workspace 返回归口画像', async () => {
  const db = openHubDb()
  const { registerProject, addProjectAlias } = await import('../lib/identity.js')
  const { createTask } = await import('../lib/ledger.js')
  const { recordAttribution } = await import('../lib/attribution-history.js')
  const regFocus = registerProject(db, {
    workspaceId: 'ws-focus',
    rootPath: 'C:\\fake\\focus-app',
    title: '焦点工作区',
    now: Date.now()
  })
  const reg = registerProject(db, {
    workspaceId: 'ws-clinic',
    rootPath: 'C:\\fake\\clinic-study',
    title: '临床研究',
    now: Date.now()
  })
  addProjectAlias(db, { projectId: reg.projectId, alias: '病例统计', actor: 'test', now: Date.now() })
  const histTask = createTask(db, {
    projectId: reg.projectId,
    title: '整理病例统计基线表',
    requirement: '整理病例统计基线表',
    source: 'wechat',
    now: Date.now()
  })
  recordAttribution(db, {
    text: '整理病例统计基线表',
    source: 'wechat',
    decidedBy: 'confirm',
    chosenProjectId: reg.projectId,
    confidence: 1,
    taskId: histTask.task.id,
    now: Date.now()
  })

  let capturedSystem = ''
  let capturedToolResult = ''
  let turn = 0
  const llm = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          turn += 1
          if (turn === 1) {
            capturedSystem = String(req.system || '')
            assert.ok(Array.isArray(req.tools) && req.tools.some((t) => t.name === 'hub_match_workspace'), '自动挂载按需工具 hub_match_workspace')
            yield {
              type: 'block-end',
              index: 0,
              block: { type: 'tool-call', id: 'call_ws_1', name: 'hub_match_workspace', arguments: JSON.stringify({ query: '病例统计' }) }
            }
            return
          }
          const toolMsg = req.messages.find((m) => m.role === 'tool' && m.toolCallId === 'call_ws_1')
          capturedToolResult = (toolMsg && toolMsg.content && toolMsg.content[0] && toolMsg.content[0].text) || ''
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'dispatch',
              reply: '已准备派发给临床研究工作区。',
              speech: '已准备派发给临床研究。',
              draft: {
                workspaceId: 'ws-clinic',
                workspaceTitle: '临床研究',
                mode: 'acp',
                acpAgent: 'agy',
                title: '整理病例统计表格',
                prompt: '整理病例统计表格'
              }
            })
          }
        }
      }
    }
  }

  const res = await runJarvisChat({
    db,
    llm,
    activeWorkspaceId: regFocus.workspaceId,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '帮我做一下病例统计' }],
    agents: [{ id: 'agy', title: 'Antigravity', models: [] }]
  })
  assert.equal(res.ok, true)
  assert.equal(res.decision, 'dispatch')
  assert.equal(res.draft.workspaceId, 'ws-clinic')
  // 常驻 systemPrompt 携带轻量 workspaceIndex（仅 id/title/aliases），不塞全量工作区画像与历史落卡
  assert.ok(capturedSystem.includes('"activeWorkspace":{"workspaceId":"ws-focus","title":"焦点工作区","folder":"focus-app"}'))
  assert.ok(capturedSystem.includes('"workspaceIndex"'), 'systemPrompt 应附带轻量工作区目录 workspaceIndex 以便 0 工具调用直出草案')
  assert.ok(capturedSystem.includes('"ws-clinic"'), 'workspaceIndex 应包含目标工作区 ID')
  assert.equal(capturedSystem.includes('整理病例统计基线表'), false, 'systemPrompt 不常驻注入其他工作区历史落卡')
  // 按需调用 hub_match_workspace 返回完整归口画像（aliases + recentPlacements）
  assert.equal(res.usedTools.length, 1)
  assert.equal(res.usedTools[0].name, 'hub_match_workspace')
  assert.equal(res.usedTools[0].ok, true)
  assert.ok(capturedToolResult.includes('病例统计'), 'hub_match_workspace 返回工作区别名')
  assert.ok(capturedToolResult.includes('recentPlacements'), 'hub_match_workspace 返回近期落卡历史')
  assert.ok(capturedToolResult.includes('整理病例统计基线表'), 'hub_match_workspace 返回匹配的历史落卡记录')
  db.close()
})

test('runJarvisChat 注入角色身份卡（请求体 persona 与 globalThis 桥接），并保留 JSON 输出纪律', async () => {
  const PERSONA_KEY = Symbol.for('dsh.starshipPilotPersona')
  const prev = globalThis[PERSONA_KEY]
  const captured = []
  const mkLlm = () => ({
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          captured.push(String(req.system || ''))
          yield { type: 'text-delta', text: JSON.stringify({ decision: 'answer', reply: '好的舰长。', speech: '好的舰长。', draft: null }) }
        }
      }
    }
  })
  try {
    // 1) 请求体直接携带 persona
    await runJarvisChat({
      llm: mkLlm(),
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', text: '你好' }],
      persona: { id: 'deepseek', displayName: '小深', userTitle: '舰长', identity: '舰长的专属领航员', style: '干脆利落先说结论', extraRules: '不要用颜文字' }
    })
    assert.ok(captured[0].includes('【当前角色身份卡】'))
    assert.ok(captured[0].includes('小深') && captured[0].includes('舰长') && captured[0].includes('干脆利落先说结论') && captured[0].includes('不要用颜文字'))
    assert.ok(captured[0].includes('"decision"'), '身份卡不替代 JSON 输出纪律')

    // 2) 未传 persona 时回退读取 dsh-starship-pilot 提供的全局桥接
    globalThis[PERSONA_KEY] = {
      contractVersion: 1,
      getActivePersona: () => ({ id: 'astra', displayName: 'Codex 娘', userTitle: '指挥官', identity: '白龙前辈', style: '冷静克制' })
    }
    await runJarvisChat({
      ctx: { get() { return undefined } },
      llm: mkLlm(),
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', text: '你好' }]
    })
    assert.ok(captured[1].includes('Codex 娘') && captured[1].includes('指挥官') && captured[1].includes('冷静克制'))

    // 3) 都没有时不注入身份卡
    delete globalThis[PERSONA_KEY]
    await runJarvisChat({
      llm: mkLlm(),
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', text: '你好' }]
    })
    assert.equal(captured[2].includes('【当前角色身份卡】'), false)
  } finally {
    if (prev === undefined) delete globalThis[PERSONA_KEY]
    else globalThis[PERSONA_KEY] = prev
  }
})

test('stripLeakedToolMarkup 与 parseJarvisChatReply 彻底清洗 DeepSeek DSML 泄露标签', () => {
  const leaked = '<｜DSML｜calls>\n<｜DSML｜invoke name="de_transcript">\n</｜DSML｜invoke>\n</｜DSML｜calls>'
  assert.equal(stripLeakedToolMarkup(leaked), '')
  const parsed = parseJarvisChatReply(leaked, SAMPLE_CATALOG)
  assert.equal(parsed.reply.includes('DSML'), false)
  assert.equal(parsed.speech.includes('DSML'), false)

  const mixed = leaked + '\n{"decision":"dispatch","reply":"准备派发","speech":"准备派发","draft":{"workspaceTitle":"dsh-agent-cockpit","title":"打通落卡","prompt":"打通人物聊天落卡"}}'
  const parsedMixed = parseJarvisChatReply(mixed, SAMPLE_CATALOG)
  assert.equal(parsedMixed.decision, 'dispatch')
  assert.equal(parsedMixed.draft.workspaceId, 'ws-cockpit')
})

test('runJarvisChat: 拦截同一工具失控循环，并在达轮次上限时改用无 tool 历史纯净收口防 DSML 泄露', async () => {
  const reqs = []
  let callCount = 0
  let memExecCount = 0
  const llm = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          reqs.push(req)
          callCount += 1
          if (req.tools && req.tools.length) {
            yield {
              type: 'block-end',
              index: 0,
              block: { type: 'tool-call', id: `call_mem_${callCount}`, name: 'memory', arguments: JSON.stringify({ q: `q${callCount}` }) }
            }
            return
          }
          // 最终无工具收口轮：确认消息里不再携带 role=tool 或 tool-call 块，防止触发 DeepSeek DSML 泄露
          assert.equal(req.messages.some((m) => m.role === 'tool'), false)
          assert.equal(req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool-call')), false)
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              decision: 'dispatch',
              reply: '已整理好派单草案，将打通人物聊天落卡任务派给 dsh-agent-cockpit。',
              speech: '准备派给 cockpit 工作区处理，确认后我就发出去。',
              draft: {
                workspaceTitle: 'dsh-agent-cockpit',
                mode: 'acp',
                acpAgent: 'agy',
                title: '打通人物模型聊天落卡',
                prompt: '打通 dsh-starship-pilot 人物模型跨页面聊天的落卡功能。'
              }
            })
          }
        }
      }
    }
  }
  const mockTools = [
    {
      name: 'memory',
      description: '查记忆',
      parameters: { type: 'object', properties: { q: { type: 'string' } } },
      async execute(args) {
        memExecCount += 1
        return { ok: true, hit: args.q }
      }
    }
  ]

  const res = await runJarvisChat({
    llm,
    tools: mockTools,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '把人物模型聊天的落卡功能打通' }],
    workspaces: SAMPLE_CATALOG.workspaces,
    agents: SAMPLE_CATALOG.agents,
    maxToolRounds: 4
  })

  assert.equal(res.ok, true)
  assert.equal(memExecCount, 3, '同一工具最多执行 3 次即触发防循环拦截')
  assert.equal(res.decision, 'dispatch')
  assert.equal(res.draft.workspaceId, 'ws-cockpit')
  assert.equal(res.reply.includes('DSML'), false)
  assert.equal(reqs[reqs.length - 1].tools, undefined)
})

test('HTTP GET /jarvis/chat/catalog 与 POST /jarvis/dispatch 支持跨页建卡启动与追入已有会话', async () => {
  const db = openHubDb()
  const { registerProject } = await import('../lib/identity.js')
  const reg = registerProject(db, {
    workspaceId: 'ws-pilot',
    rootPath: 'C:\\work\\dsh-starship-pilot',
    title: 'dsh-starship-pilot',
    now: Date.now()
  })

  const launchedIds = []
  const handler = createHttpHandler({
    db,
    logger: { warn() {} },
    workspacesHome: 'C:\\work',
    launchTask: async ({ taskId }) => {
      launchedIds.push(taskId)
      return { ok: true, sessionId: 'sess-new-1' }
    }
  })

  // 1) 目录接口应返回已登记工作区与 rootDir
  const catRes = fakeResponse()
  await handler(fakeRequest('GET', `${API_PREFIX}/jarvis/chat/catalog`), catRes)
  assert.equal(catRes.state.status, 200)
  const catJson = JSON.parse(catRes.state.body)
  assert.equal(catJson.ok, true)
  assert.equal(catJson.rootDir, 'C:\\work')
  assert.ok(catJson.workspaces.some((w) => w.workspaceId === 'ws-pilot' && w.projectId === reg.projectId))

  // 2) 新建会话落卡并自动启动
  const dispRes = fakeResponse()
  await handler(fakeRequest('POST', `${API_PREFIX}/jarvis/dispatch`, {
    workspaceId: 'ws-pilot',
    mode: 'acp',
    acpAgent: 'agy',
    acpModel: 'gemini-3-pro',
    acpEffort: 'high',
    title: '打通桌宠落卡',
    prompt: '在桌宠聊天框中实现完整落卡确认流程。'
  }), dispRes)
  assert.equal(dispRes.state.status, 201)
  const dispJson = JSON.parse(dispRes.state.body)
  assert.equal(dispJson.ok, true)
  assert.equal(dispJson.mode, 'launch')
  assert.equal(dispJson.launch.ok, true)
  assert.equal(launchedIds.length, 1)
  assert.equal(launchedIds[0], dispJson.task.id)
  const cardMeta = JSON.parse(dispJson.task.cardMeta || '{}')
  assert.equal(cardMeta.mode, 'acp')
  assert.equal(cardMeta.acpAgent, 'agy')
  assert.equal(cardMeta.acpModel, 'gemini-3-pro')

  // 3) 追入已有会话模式（绑定目标会话并尝试投递，不再新建重复启动）
  const appendRes = fakeResponse()
  await handler(fakeRequest('POST', `${API_PREFIX}/jarvis/dispatch`, {
    workspaceId: 'ws-pilot',
    targetSessionId: 'sess-existing-99',
    title: '补充测试',
    prompt: '顺便把单元测试也补齐。'
  }), appendRes)
  assert.equal(appendRes.state.status, 200)
  const appendJson = JSON.parse(appendRes.state.body)
  assert.equal(appendJson.ok, true)
  assert.equal(appendJson.mode, 'append')
  assert.equal(appendJson.task.assignmentSessionId, 'sess-existing-99')
  assert.equal(launchedIds.length, 1, '追入已有会话不应重复触发 launchTask')

  // 4) 定时落卡模式（scheduleAt > now）：不立刻 launchTask，返回 mode='scheduled' 且落库 schedule_at
  const futureMs = Date.now() + 3600 * 1000
  const schedRes = fakeResponse()
  await handler(fakeRequest('POST', `${API_PREFIX}/jarvis/dispatch`, {
    workspaceId: 'ws-pilot',
    title: '16点定时体检',
    prompt: '16:00 定时只读检查项目进度',
    scheduleAt: futureMs
  }), schedRes)
  assert.equal(schedRes.state.status, 201)
  const schedJson = JSON.parse(schedRes.state.body)
  assert.equal(schedJson.ok, true)
  assert.equal(schedJson.mode, 'scheduled')
  assert.equal(schedJson.task.scheduleAt, futureMs)
  assert.equal(launchedIds.length, 1, '定时任务落卡时不得立刻触发 launchTask')

  // 5) 仅落待办模式（todoOnly=true）：不入队、不启动，返回 mode='todo'
  const todoRes = fakeResponse()
  await handler(fakeRequest('POST', `${API_PREFIX}/jarvis/dispatch`, {
    workspaceId: 'ws-pilot',
    title: '稍后处理待办',
    prompt: '先记录进待办，稍后手动启动',
    todoOnly: true
  }), todoRes)
  assert.equal(todoRes.state.status, 201)
  const todoJson = JSON.parse(todoRes.state.body)
  assert.equal(todoJson.ok, true)
  assert.equal(todoJson.mode, 'todo')
  assert.equal(todoJson.task.state, 'todo')
  assert.equal(launchedIds.length, 1, '仅落待办模式不得触发 launchTask')
  db.close()
})

test('collectChatTools 白名单过滤重型与越权建卡工具，parseScheduleAtValue 解析本地定时字符串', () => {
  const mk = (name) => ({ name, description: name, parameters: { type: 'object', properties: {} }, async execute() { return { ok: true } } })
  const fakeCtx = {
    get(key) {
      if (key === 'tools') {
        return {
          registrations: {
            getAll: () => [
              mk('hub_recent_tasks'),
              mk('hub_create_task'),
              mk('hub_create_workspace'),
              mk('memory'),
              mk('de_transcript'),
              mk('meeting_notes_read'),
              mk('r_run'),
              mk('r_vars'),
              mk('univer_read'),
              mk('dsh_music'),
              mk('video_play'),
              mk('web_search'),
              mk('wallpaper_switch'),
              mk('run_code')
            ]
          }
        }
      }
      return undefined
    }
  }
  const collected = collectChatTools(fakeCtx, null, [mk('hub_match_workspace')])
  const names = new Set(collected.names)
  assert.equal(names.has('hub_match_workspace'), true)
  assert.equal(names.has('hub_recent_tasks'), true)
  assert.equal(names.has('memory'), true)
  assert.equal(names.has('meeting_notes_read'), true)
  assert.equal(names.has('dsh_music'), true)
  assert.equal(names.has('video_play'), true)
  assert.equal(names.has('web_search'), true)
  assert.equal(names.has('wallpaper_switch'), true)
  assert.equal(names.has('hub_create_task'), false, '禁止中枢对话绕过确认卡私自调用 hub_create_task')
  assert.equal(names.has('hub_create_workspace'), false, '禁止中枢对话绕过确认卡私自调用 hub_create_workspace')
  assert.equal(names.has('r_run'), false, '中枢对话应过滤重型 R 工具')
  assert.equal(names.has('univer_read'), false, '中枢对话应过滤 Office 重型工具')
  assert.equal(names.has('run_code'), false)
  assert.equal(isAllowedChatTool('r_run'), false)
  assert.equal(isAllowedChatTool('hub_create_task'), false)

  // parseScheduleAtValue 支持未来 YYYY-MM-DD HH:mm、毫秒时间戳与非法/过去时间归零
  const futureStr = '2099-12-31 16:00'
  const parsedMs = parseScheduleAtValue(futureStr)
  assert.ok(parsedMs > Date.now(), '应正确解析未来本地时间字符串')
  assert.equal(parseScheduleAtValue('2020-01-01 08:00'), 0, '过去时间应归零')
  assert.equal(parseScheduleAtValue(0), 0)

  const parsedDraft = parseJarvisChatReply(JSON.stringify({
    decision: 'dispatch',
    reply: '已准备定时检查',
    speech: '已准备定时检查',
    draft: {
      workspaceId: 'ws-cockpit',
      title: '定时检查',
      prompt: '检查项目进度',
      scheduleAt: futureStr,
      todoOnly: true
    }
  }), SAMPLE_CATALOG)
  assert.equal(parsedDraft.draft.scheduleAt, parsedMs, 'draft.scheduleAt 应自动解析为未来毫秒时间戳')
  assert.equal(parsedDraft.draft.todoOnly, false, '有 scheduleAt 时 todoOnly 自动置为 false')

  // draft 自动预填新建工作区与追入已有会话
  const newWsDraft = parseJarvisChatReply(JSON.stringify({
    decision: 'confirm_dispatch',
    reply: '准备在核心插件下新建子工作区并派发',
    speech: '准备新建工作区并派发',
    draft: {
      createWorkspaceName: 'my-new-tool',
      parentWorkspaceId: 'ws-cockpit',
      mode: 'acp',
      acpAgent: 'agy',
      title: '初始化子项目',
      prompt: '初始化 my-new-tool 子项目'
    }
  }), SAMPLE_CATALOG)
  assert.equal(newWsDraft.decision, 'confirm_dispatch', '带 createWorkspaceName 时 confirm_dispatch 应放行')
  assert.equal(newWsDraft.draft.createWorkspaceName, 'my-new-tool')
  assert.equal(newWsDraft.draft.parentWorkspaceId, 'ws-cockpit')

  const appendSessDraft = parseJarvisChatReply(JSON.stringify({
    decision: 'dispatch',
    reply: '已选中老会话',
    speech: '已选中老会话',
    draft: {
      workspaceId: 'ws-cockpit',
      targetSessionId: 'sess-prev-42',
      targetSessionTitle: '修复法阵抖动',
      title: '继续调法阵亮度',
      prompt: '把法阵亮度再调柔和一点'
    }
  }), SAMPLE_CATALOG)
  assert.equal(appendSessDraft.draft.targetSessionId, 'sess-prev-42')
  assert.equal(appendSessDraft.draft.targetSessionTitle, '修复法阵抖动')
})

test('5 个 Cockpit 专属工具（overview / task_detail / pending_inbox / workspace_sessions / task_action）与 workspaceIndex.lastExec', async () => {
  const db = openHubDb()
  const { registerProject } = await import('../lib/identity.js')
  const ledger = await import('../lib/ledger.js')
  const nowMs = Date.now()
  const reg = registerProject(db, {
    workspaceId: 'ws-core',
    rootPath: 'C:\\work\\core-plugins',
    title: '核心插件',
    now: nowMs
  })

  // 建一张带 ACP 配置并已绑定会话的定时任务 + 一张待办任务 + 一条待确认落卡
  const t1 = ledger.createTask(db, {
    projectId: reg.projectId,
    title: '16点体检核心插件',
    requirement: '只读检查核心插件 git 与单测状态',
    source: 'direct',
    enqueue: false,
    scheduleAt: nowMs + 7200_000,
    mode: 'acp',
    acpAgent: 'codex',
    acpModel: 'codex',
    acpEffort: 'medium',
    sessionId: 'sess-core-001',
    actor: 'jarvis-chat',
    now: nowMs
  })
  db.prepare('UPDATE tasks SET assignment_session_id = ? WHERE task_id = ?').run('sess-core-001', t1.task.id)

  const t2 = ledger.createTask(db, {
    projectId: reg.projectId,
    title: '待删除的重复废卡',
    requirement: '测试删除',
    source: 'direct',
    enqueue: false,
    actor: 'agent',
    now: nowMs - 1000
  })

  db.prepare(`
    INSERT INTO ingress_pending(source, external_id, request_hash, text, sender, candidates, reason, status, created_at)
    VALUES('wechat', 'wx:1', 'hash-1', '帮我看下统计表格', '张老师', '[{"workspaceId":"ws-core","title":"核心插件"}]', 'confirm', 'pending', ?)
  `).run(nowMs)

  const launched = []
  const tools = buildJarvisCockpitTools({
    db,
    workspaces: [{ workspaceId: 'ws-core', projectId: reg.projectId, title: '核心插件' }],
    launchTask: async ({ taskId }) => {
      launched.push(taskId)
      return { ok: true, sessionId: 'sess-started-now' }
    },
    now: () => nowMs
  })
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

  // 1) cockpit_overview
  const ov = await byName.cockpit_overview.execute({})
  assert.equal(ov.ok, true)
  assert.equal(ov.counts.scheduled, 1)
  assert.equal(ov.counts.todo, 1)
  assert.equal(ov.counts.pendingInbox, 1)
  assert.equal(ov.scheduled[0].taskId, t1.task.id)

  // 2) cockpit_task_detail
  const det = await byName.cockpit_task_detail.execute({ taskId: t1.task.id.slice(0, 8) })
  assert.equal(det.ok, true)
  assert.equal(det.task.title, '16点体检核心插件')
  assert.equal(det.task.executor.acpAgent, 'codex')
  assert.equal(det.requirements.length, 1)

  // 3) cockpit_pending_inbox
  const inbox = await byName.cockpit_pending_inbox.execute({})
  assert.equal(inbox.ok, true)
  assert.equal(inbox.count, 1)
  assert.equal(inbox.items[0].sender, '张老师')

  // 4) cockpit_workspace_sessions
  const sessRes = await byName.cockpit_workspace_sessions.execute({ workspaceId: '核心插件' })
  assert.equal(sessRes.ok, true)
  assert.equal(sessRes.workspaceId, 'ws-core')
  assert.equal(sessRes.sessions[0].sessionId, 'sess-core-001')

  // 5) cockpit_task_action: reschedule -> start_now -> cancel -> delete
  const newSched = '2099-12-31 18:30'
  const resched = await byName.cockpit_task_action.execute({ action: 'reschedule', taskId: t1.task.id, scheduleAt: newSched })
  assert.equal(resched.ok, true)
  assert.equal(resched.scheduleAt, parseScheduleAtValue(newSched, nowMs))

  const started = await byName.cockpit_task_action.execute({ action: 'start_now', taskId: t1.task.id })
  assert.equal(started.ok, true)
  assert.equal(started.state, 'queued')
  assert.deepEqual(launched, [t1.task.id])

  const cancelled = await byName.cockpit_task_action.execute({ action: 'cancel', taskId: t1.task.id })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.endReason, 'stopped')

  const deleted = await byName.cockpit_task_action.execute({ action: 'delete', query: '重复废卡' })
  assert.equal(deleted.ok, true)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.hardDeleted, true)

  // 6) 验证 runJarvisChat 自动挂载 5 个 cockpit_* 工具并在 workspaceIndex 中携带 lastExec
  let capturedSys = ''
  let capturedToolNames = []
  const llm = {
    async prepareCall(opts) {
      return {
        config: { provider: opts.provider, model: opts.model },
        async *stream(req) {
          capturedSys = String(req.system || '')
          capturedToolNames = (req.tools || []).map((x) => x.name)
          yield { type: 'text-delta', text: JSON.stringify({ decision: 'answer', reply: '收到', speech: '收到', draft: null }) }
        }
      }
    }
  }
  const chatRes = await runJarvisChat({
    db,
    llm,
    modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
    messages: [{ role: 'user', text: '现在有哪些任务' }]
  })
  assert.equal(chatRes.ok, true)
  for (const tn of ['cockpit_overview', 'cockpit_task_detail', 'cockpit_pending_inbox', 'cockpit_workspace_sessions', 'cockpit_task_action']) {
    assert.ok(capturedToolNames.includes(tn), `runJarvisChat 应自动挂载专属工具 ${tn}`)
  }
  assert.ok(capturedSys.includes('"lastExec":{"mode":"acp","acpAgent":"codex","acpModel":"codex","acpEffort":"medium"}'), 'workspaceIndex 应携带各工作区最近一次常用执行器 lastExec')
  db.close()
})

test('5 个 Obsidian 全库工具（browse/search/read/edit/organize）安全护栏、双链反链与按需挂载', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-obs-tools-'))
  const vaultDir = path.join(tmpBase, 'vault')
  const snapDir = path.join(tmpBase, 'ai-snapshots')
  try {
    fs.mkdirSync(path.join(vaultDir, '01-日常'), { recursive: true })
    fs.mkdirSync(path.join(vaultDir, '02-知识'), { recursive: true })
    fs.mkdirSync(path.join(vaultDir, 'DSH 记忆'), { recursive: true })

    fs.writeFileSync(
      path.join(vaultDir, '01-日常', '近期安排.md'),
      '# 近期安排\n- [ ] 周三上午体检 #健康\n- 联系 [[张医生]] 确认报告\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(vaultDir, '02-知识', '张医生.md'),
      '# 张医生\n心内科专家，参考 [[近期安排]]\n#人脉 #医疗\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(vaultDir, 'DSH 记忆', 'project.md'),
      '# 只读项目记忆\n不可通过 Obsidian 工具改写\n',
      'utf8'
    )

    const tools = buildJarvisObsidianTools({ vaultPath: vaultDir, snapshotDir: snapDir })
    assert.equal(tools.length, 5)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    // 1) obsidian_browse: tree / recent / tags
    const treeRes = await byName.obsidian_browse.execute({ mode: 'tree' })
    assert.equal(treeRes.ok, true)
    assert.ok(treeRes.folders.includes('01-日常'))
    assert.ok(treeRes.notes.some((n) => n.path === '01-日常/近期安排.md'))

    const tagsRes = await byName.obsidian_browse.execute({ mode: 'tags' })
    assert.equal(tagsRes.ok, true)
    assert.ok(tagsRes.tags.some((t) => t.tag === '#健康'))

    // 2) obsidian_search
    const searchRes = await byName.obsidian_search.execute({ query: '体检' })
    assert.equal(searchRes.ok, true)
    assert.equal(searchRes.matches.length, 1)
    assert.equal(searchRes.matches[0].path, '01-日常/近期安排.md')

    // 3) obsidian_read: 含标题、标签、outlinks 与 backlinks
    const readRes = await byName.obsidian_read.execute({ path: '01-日常/近期安排.md' })
    assert.equal(readRes.ok, true)
    assert.ok(readRes.outlinks.includes('张医生'))
    assert.ok(readRes.backlinks.some((b) => b.path === '02-知识/张医生.md'))

    // 4) obsidian_edit: append + replace + create + 库外快照留痕
    const appendRes = await byName.obsidian_edit.execute({
      action: 'append',
      path: '01-日常/近期安排.md',
      content: '- [ ] 周五晚上看电影 #生活'
    })
    assert.equal(appendRes.ok, true)
    assert.equal(appendRes.snapshotSaved, true, '修改已有笔记前应在库外 ai-snapshots 生成快照')
    assert.ok(fs.existsSync(snapDir) && fs.readdirSync(snapDir).length >= 1, '快照目录应落盘旧版备份文件')

    const repRes = await byName.obsidian_edit.execute({
      action: 'replace',
      path: '01-日常/近期安排.md',
      find: '- [ ] 周三上午体检',
      replaceWith: '- [x] 周三上午体检'
    })
    assert.equal(repRes.ok, true)
    const afterRep = fs.readFileSync(path.join(vaultDir, '01-日常', '近期安排.md'), 'utf8')
    assert.ok(afterRep.includes('- [x] 周三上午体检'))
    assert.ok(afterRep.includes('周五晚上看电影'))

    const createRes = await byName.obsidian_edit.execute({
      action: 'create',
      path: '03-灵感/临时想法.md',
      content: '# 临时想法\n测试新建笔记 [[近期安排]]\n'
    })
    assert.equal(createRes.ok, true)
    assert.ok(fs.existsSync(path.join(vaultDir, '03-灵感', '临时想法.md')))

    // 5) 安全护栏：拦截 DSH 记忆 写入与路径越权
    const protEdit = await byName.obsidian_edit.execute({
      action: 'append',
      path: 'DSH 记忆/project.md',
      content: '试图篡改'
    })
    assert.equal(protEdit.ok, false)

    const travEdit = await byName.obsidian_edit.execute({
      action: 'create',
      path: '../outside.md',
      content: '越权'
    })
    assert.equal(travEdit.ok, false)

    // 6) obsidian_organize: move + rename + trash（软删进 .trash）
    const moveRes = await byName.obsidian_organize.execute({
      action: 'move',
      path: '03-灵感/临时想法.md',
      targetFolder: '02-知识'
    })
    assert.equal(moveRes.ok, true)
    assert.equal(fs.existsSync(path.join(vaultDir, '03-灵感', '临时想法.md')), false)
    assert.equal(fs.existsSync(path.join(vaultDir, '02-知识', '临时想法.md')), true)

    const renRes = await byName.obsidian_organize.execute({
      action: 'rename',
      path: '02-知识/临时想法.md',
      newName: '沉淀想法'
    })
    assert.equal(renRes.ok, true)
    assert.equal(fs.existsSync(path.join(vaultDir, '02-知识', '沉淀想法.md')), true)

    const trashRes = await byName.obsidian_organize.execute({
      action: 'trash',
      path: '02-知识/沉淀想法.md'
    })
    assert.equal(trashRes.ok, true)
    assert.equal(fs.existsSync(path.join(vaultDir, '02-知识', '沉淀想法.md')), false)
    assert.ok(trashRes.trashedTo.startsWith('.trash/'))
    assert.equal(fs.existsSync(path.join(vaultDir, trashRes.trashedTo)), true)

    // 7) runJarvisChat 挂载 5 个 obsidian_* 工具且不自动预加载笔记正文进 systemPrompt
    let capturedSys = ''
    let capturedTools = []
    const llm = {
      async prepareCall(opts) {
        return {
          config: { provider: opts.provider, model: opts.model },
          async *stream(req) {
            capturedSys = String(req.system || '')
            capturedTools = (req.tools || []).map((t) => t.name)
            yield { type: 'text-delta', text: JSON.stringify({ decision: 'answer', reply: '收到', speech: '收到', draft: null }) }
          }
        }
      }
    }
    const chatRes = await runJarvisChat({
      llm,
      obsidianVaultPath: vaultDir,
      obsidianSnapshotDir: snapDir,
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', text: '帮我查一下体检安排' }]
    })
    assert.equal(chatRes.ok, true)
    for (const tn of ['obsidian_browse', 'obsidian_search', 'obsidian_read', 'obsidian_edit', 'obsidian_organize']) {
      assert.ok(capturedTools.includes(tn), `runJarvisChat 应挂载 Obsidian 工具 ${tn}`)
    }
    assert.equal(capturedSys.includes('周三上午体检'), false, '不预加载 Obsidian 笔记正文到系统提示词')
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('3 个小米无线手机工具（phone_status/inspect/action）：mDNS重连、中文粘贴、支付红线硬拦截与多轮导航', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-phone-tools-'))
  const cfgFile = path.join(tmpBase, 'phone-config.json')
  const adbLog = []
  let connected = false
  let clipboardHistory = []
  let restoredClip = null

  const SAMPLE_CHECKOUT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<hierarchy rotation="0">
  <node text="" resource-id="" class="android.widget.FrameLayout" package="com.sankuai.meituan" content-desc="" clickable="false" bounds="[0,0][1200,2670]">
    <node text="荣华·EE康城西区" resource-id="com.sankuai.meituan:id/addr" class="android.widget.TextView" package="com.sankuai.meituan" content-desc="" clickable="true" bounds="[40,180][700,260]" />
    <node text="外卖" resource-id="com.sankuai.meituan:id/wm" class="android.widget.TextView" package="com.sankuai.meituan" content-desc="" clickable="true" bounds="[20,430][250,670]" />
    <node text="生椰拿铁" resource-id="com.sankuai.meituan:id/search_edit_text" class="android.widget.EditText" package="com.sankuai.meituan" content-desc="" clickable="true" bounds="[160,170][890,260]" />
    <node text="合计 ¥26.8" resource-id="com.sankuai.meituan:id/total_price" class="android.widget.TextView" package="com.sankuai.meituan" content-desc="" clickable="false" bounds="[60,2450][420,2550]" />
    <node text="提交订单" resource-id="com.sankuai.meituan:id/btn_submit" class="android.widget.Button" package="com.sankuai.meituan" content-desc="" clickable="true" bounds="[760,2440][1140,2560]" />
    <node text="立即支付" resource-id="com.sankuai.meituan:id/btn_pay" class="android.widget.Button" package="com.sankuai.meituan" content-desc="" clickable="true" bounds="[760,2280][1140,2390]" />
  </node>
</hierarchy>`

  const fakeRunAdb = async (args) => {
    adbLog.push(args.join(' '))
    if (args[0] === 'devices') {
      return {
        stdout: connected
          ? 'List of devices attached\n192.168.31.229:43135   device model:24129PN74C\n'
          : 'List of devices attached\n',
        stderr: ''
      }
    }
    if (args[0] === 'mdns' && args[1] === 'services') {
      return { stdout: 'adb-9e170af9-JbdhOj\t_adb-tls-connect._tcp\t192.168.31.229:43135\n', stderr: '' }
    }
    if (args[0] === 'connect' && args[1] === '192.168.31.229:43135') {
      connected = true
      return { stdout: 'connected to 192.168.31.229:43135\n', stderr: '' }
    }
    if (args.includes('wm') && args.includes('size')) {
      return { stdout: 'Physical size: 1200x2670\n', stderr: '' }
    }
    if (args.includes('cat') && args.includes('/sdcard/dsh_phone_ui.xml')) {
      return { stdout: SAMPLE_CHECKOUT_XML, stderr: '' }
    }
    return { stdout: 'OK\n', stderr: '' }
  }

  try {
    const tools = buildJarvisPhoneTools({
      adbPath: 'fake-adb',
      configFile: cfgFile,
      runAdb: fakeRunAdb,
      setClipboard: async (txt) => {
        clipboardHistory.push(txt)
        return { ok: true, prev: 'old-clip-text' }
      },
      restoreClipboard: async (prev) => {
        restoredClip = prev
      }
    })
    assert.equal(tools.length, 3)
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    // 1) mDNS 自动发现并连接
    const st = await byName.phone_status.execute({})
    assert.equal(st.ok, true)
    assert.equal(st.connected, true)
    assert.equal(st.serial, '192.168.31.229:43135')

    // 2) phone_inspect 解析紧凑元素 + 检测结算页 checkoutDetected
    const insp = await byName.phone_inspect.execute({})
    assert.equal(insp.ok, true)
    assert.equal(insp.fgPackage, 'com.sankuai.meituan')
    assert.equal(insp.checkoutDetected, true)
    assert.ok(insp.items.some((it) => it.text === '提交订单' && it.blockedPayment === true))

    // 3) 安全点击普通按钮「外卖」成功
    const tapOk = await byName.phone_action.execute({ action: 'tap', text: '外卖', waitMs: 0 })
    assert.equal(tapOk.ok, true)
    assert.equal(tapOk.tapped.x, 135)
    assert.equal(tapOk.tapped.y, 550)

    // 4) 支付安全红线：按文字点「提交订单」硬拦截
    const blockByText = await byName.phone_action.execute({ action: 'tap', text: '提交订单', waitMs: 0 })
    assert.equal(blockByText.ok, false)
    assert.equal(blockByText.blockedBySafetyGuard, true)
    assert.equal(adbLog.some((cmd) => cmd.includes('input tap 950 2500')), false, '绝不允许真正执行点击提交订单')

    // 5) 支付安全红线：按坐标绕过点击「立即支付」(950, 2335) 同样硬拦截
    const blockByCoord = await byName.phone_action.execute({ action: 'tap', x: 950, y: 2335, waitMs: 0 })
    assert.equal(blockByCoord.ok, false)
    assert.equal(blockByCoord.blockedBySafetyGuard, true)
    assert.equal(adbLog.some((cmd) => cmd.includes('input tap 950 2335')), false, '绝不允许通过坐标点击立即支付')

    // 6) 中文输入走剪贴板粘贴 + 恢复用户原剪贴板 + 自动回车
    const inp = await byName.phone_action.execute({ action: 'input_text', text: '瑞幸咖啡', submit: true, waitMs: 0 })
    assert.equal(inp.ok, true)
    assert.deepEqual(clipboardHistory, ['瑞幸咖啡'])
    assert.equal(restoredClip, 'old-clip-text')
    assert.ok(adbLog.some((cmd) => cmd.includes('input keyevent 279')))
    assert.ok(adbLog.some((cmd) => cmd.includes('input keyevent 66')))

    // 7) 独立校验 checkPaymentSafetyGuard & parseUiHierarchyXml
    const parsed = parseUiHierarchyXml(SAMPLE_CHECKOUT_XML)
    assert.equal(checkPaymentSafetyGuard({ x: 900, y: 2500, allNodes: parsed.allNodes }).blocked, true)
    assert.equal(checkPaymentSafetyGuard({ x: 135, y: 550, allNodes: parsed.allNodes }).blocked, false)

    // 8) 验证 runJarvisChat 允许 phone_action 超过普通 3 次上限（如连续 5 步导航到结算页）
    let step = 0
    const llm = {
      async prepareCall(opts) {
        return {
          config: { provider: opts.provider, model: opts.model },
          async *stream() {
            step += 1
            if (step <= 5) {
              yield {
                type: 'block-end',
                index: 0,
                block: {
                  type: 'tool-call',
                  id: `call_ph_${step}`,
                  name: 'phone_action',
                  arguments: JSON.stringify(step === 1 ? { action: 'open_app', app: '美团', waitMs: 0 } : { action: 'swipe', direction: 'up', waitMs: 0 })
                }
              }
              return
            }
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                decision: 'answer',
                reply: '已停在结算页，实付 26.8 元，请在妙享桌面确认付款。',
                speech: '已经放到结算页了，实付二十六块八，你确认一下就付吧。',
                draft: null
              })
            }
          }
        }
      }
    }
    const flowRes = await runJarvisChat({
      llm,
      tools,
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      messages: [{ role: 'user', text: '帮我在美团点杯瑞幸生椰拿铁' }]
    })
    assert.equal(flowRes.ok, true)
    assert.equal(flowRes.usedTools.length, 5, 'phone_action 应突破普通 3 次上限完成 5 步导航')

    // 9) 淘宝闪购快捷宏 taobao_shangou_search + Themis 空 XML 自动切换本地 OCR + OCR 支付红线硬拦截 + batch 批处理
    let tbStage = 'home'
    const tbAdbLog = []
    const TB_HOME_XML = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">
      <node text="推荐" package="com.taobao.taobao" clickable="true" bounds="[200,160][320,235]" />
      <node text="闪购" content-desc="闪购,未选中" package="com.taobao.taobao" clickable="true" bounds="[372,164][474,231]" />
      <node text="" content-desc="搜索栏" package="com.taobao.taobao" clickable="true" bounds="[279,273][840,375]" />
      <node text="首页" package="com.taobao.taobao" clickable="true" bounds="[0,2423][240,2605]" />
      <node text="我的淘宝" package="com.taobao.taobao" clickable="true" bounds="[960,2423][1200,2605]" />
    </hierarchy>`
    const TB_THEMIS_EMPTY_XML = `<?xml version="1.0" encoding="UTF-8"?><hierarchy rotation="0">
      <node text="" resource-id="com.taobao.taobao:id/tms_fragment_container" package="com.taobao.taobao" clickable="false" bounds="[0,0][1200,2605]" />
    </hierarchy>`
    const tbRunAdb = async (args) => {
      tbAdbLog.push(args.join(' '))
      if (args[0] === 'devices') return { stdout: 'List of devices attached\n192.168.31.229:43135 device model:24129PN74C\n', stderr: '' }
      if (args.includes('wm') && args.includes('size')) return { stdout: 'Physical size: 1200x2670\n', stderr: '' }
      if (args.includes('keyevent') && args.includes('66')) tbStage = 'result'
      if (args.includes('cat') && args.includes('/sdcard/dsh_phone_ui.xml')) {
        return { stdout: tbStage === 'result' ? TB_THEMIS_EMPTY_XML : TB_HOME_XML, stderr: '' }
      }
      return { stdout: 'OK\n', stderr: '' }
    }
    const tbTools = buildJarvisPhoneTools({
      adbPath: 'fake-adb',
      configFile: cfgFile,
      runAdb: tbRunAdb,
      setClipboard: async (txt) => ({ ok: true, prev: txt }),
      restoreClipboard: async () => {},
      runOcr: async () => [
        { text: '瑞幸咖啡（水晶新天地店）', x1: 245, y1: 530, x2: 717, y2: 572 },
        { text: '生椰拿铁 ¥15', x1: 255, y1: 1072, x2: 481, y2: 1110 },
        { text: '提交订单', x1: 800, y1: 2440, x2: 1120, y2: 2540 }
      ]
    })
    const tbAction = tbTools.find((t) => t.name === 'phone_action')

    const presetRes = await tbAction.execute({ action: 'preset', preset: 'taobao_shangou_search', text: '瑞幸咖啡' })
    assert.equal(presetRes.ok, true)
    assert.equal(presetRes.preset, 'taobao_shangou_search')
    assert.equal(presetRes.screen.source, 'ocr', '淘宝闪购 Themis 容器应自动走本地中文 OCR 识屏')
    assert.ok(presetRes.screen.items.some((it) => it.text.includes('瑞幸咖啡（水晶新天地店）')))
    assert.equal(presetRes.screen.checkoutDetected, true)

    // OCR 页面上同样拦截对「提交订单」的坐标点击
    const ocrPayBlock = await tbAction.execute({ action: 'tap', x: 960, y: 2490, waitMs: 0 })
    assert.equal(ocrPayBlock.ok, false)
    assert.equal(ocrPayBlock.blockedBySafetyGuard, true, 'Themis/OCR 画面上的提交订单坐标也必须硬拦截')

    // batch 批处理连续执行 2 步且仅末步返回屏幕
    const batchRes = await tbAction.execute({
      action: 'batch',
      steps: [
        { action: 'tap', text: '瑞幸咖啡（水晶新天地店）', waitMs: 0 },
        { action: 'swipe', direction: 'up', waitMs: 0 }
      ]
    })
    assert.equal(batchRes.ok, true)
    assert.equal(batchRes.stepsCount, 2)
    assert.equal(batchRes.screen.source, 'ocr')

    // 10) 息屏/锁屏自动唤醒（KEYCODE_WAKEUP=224）与锁屏秒报（不盲目空转）
    let woke = false
    const lockLog = []
    const lockedTools = buildJarvisPhoneTools({
      adbPath: 'fake-adb',
      configFile: cfgFile,
      runAdb: async (args) => {
        lockLog.push(args.join(' '))
        if (args[0] === 'devices') return { stdout: 'List of devices attached\n192.168.31.229:43135 device model:24129PN74C\n', stderr: '' }
        if (args.includes('keyevent') && args.includes('224')) woke = true
        if (args.includes('dumpsys') && args.includes('policy')) {
          return { stdout: `showing=true\nscreenState=${woke ? 'SCREEN_STATE_ON' : 'SCREEN_STATE_OFF'}\n`, stderr: '' }
        }
        return { stdout: 'OK\n', stderr: '' }
      }
    })
    const lockedRes = await lockedTools.find((t) => t.name === 'phone_action').execute({
      action: 'preset',
      preset: 'taobao_shangou_search',
      text: '生椰拿铁'
    })
    assert.equal(lockedRes.ok, false)
    assert.equal(lockedRes.screenLocked, true, '密码/指纹锁屏时应自动亮屏并在 1 步内明确提示用户解锁')
    assert.ok(lockLog.some((c) => c.includes('input keyevent 224')), '检测到息屏必须自动发送 KEYCODE_WAKEUP(224) 唤醒')
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('PC 微信发送安全核对（verifyWechatHeaderMatch）、wechat_confirm 草案解析与 HTTP /jarvis/wechat-send', async () => {
  // 1) 新增只读工具白名单校验
  assert.equal(isAllowedChatTool('wechat_unread_summary'), true)
  assert.equal(isAllowedChatTool('wechat_find_contact'), true)

  // 2) OCR 顶栏标题核对（兼容空格、群人数与边缘图标噪声，严格拦截串人）
  assert.equal(verifyWechatHeaderMatch('脆弱眩晕公主八嘎豆', 'O 脆 弱 眩 晕 公 主 八 嘎 豆 0').matched, true)
  assert.equal(verifyWechatHeaderMatch('项目讨论群', '项目讨论群 (12)').matched, true)
  assert.equal(verifyWechatHeaderMatch('张老师', '王老板').matched, false)
  assert.equal(verifyWechatHeaderMatch('张老师', '').matched, false)

  // 3) parseJarvisChatReply 支持 wechat_confirm 与 wechatDraft，缺失字段自动降级 clarify
  const okDraft = parseJarvisChatReply(JSON.stringify({
    decision: 'wechat_confirm',
    reply: '已核对联系人「张老师」，请在确认卡点击填入或发送。',
    speech: '已准备好发给张老师的微信确认卡。',
    draft: null,
    wechatDraft: { recipient: '张老师', message: '老师您好，表格下午四点前发您。' }
  }), SAMPLE_CATALOG)
  assert.equal(okDraft.decision, 'wechat_confirm')
  assert.equal(okDraft.draft, null)
  assert.equal(okDraft.wechatDraft.recipient, '张老师')
  assert.equal(okDraft.wechatDraft.message, '老师您好，表格下午四点前发您。')

  const incompleteDraft = parseJarvisChatReply(JSON.stringify({
    decision: 'wechat_confirm',
    reply: '请问要发什么内容？',
    wechatDraft: { recipient: '张老师', message: '' }
  }), SAMPLE_CATALOG)
  assert.equal(incompleteDraft.decision, 'clarify')

  // 4) executePcWechatSend 校验 mode=fill / mode=send 与 headerMismatch 返回
  const fillRes = await executePcWechatSend({
    recipient: '张老师',
    message: '测试填入',
    mode: 'fill',
    runPs: async () => JSON.stringify({ ok: true, mode: 'fill', verifiedHeader: '张老师' })
  })
  assert.equal(fillRes.ok, true)
  assert.equal(fillRes.mode, 'fill')

  const mismatchRes = await executePcWechatSend({
    recipient: '张老师',
    message: '绝不能误发',
    mode: 'send',
    runPs: async () => JSON.stringify({ ok: false, code: 'HEADER_MISMATCH', headerMismatch: true, error: '防发错人拦截' })
  })
  assert.equal(mismatchRes.ok, false)
  assert.equal(mismatchRes.headerMismatch, true)

  // 5) HTTP POST /dsh-super-hub/api/v1/jarvis/wechat-send 端到端契约（200 成功 / 409 防串人拦截）
  const db = openHubDb()
  const calls = []
  const handler = createHttpHandler({
    db,
    sendWechat: async (reqObj) => {
      calls.push(reqObj)
      if (reqObj.recipient === '错人测试') {
        return { ok: false, headerMismatch: true, error: '防发错人拦截' }
      }
      return { ok: true, mode: reqObj.mode, recipient: reqObj.recipient, verifiedHeader: reqObj.recipient }
    }
  })

  const postJson = async (bodyObj) => {
    const req = Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')])
    req.method = 'POST'
    req.url = `${API_PREFIX}/jarvis/wechat-send`
    req.headers = { 'content-type': 'application/json' }
    let status = 0
    let raw = ''
    const res = {
      writeHead(code) { status = code },
      end(chunk) { if (chunk) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) }
    }
    await handler(req, res)
    return { status, body: JSON.parse(raw) }
  }

  const r1 = await postJson({ recipient: '张老师', message: '下午见', mode: 'fill' })
  assert.equal(r1.status, 200)
  assert.equal(r1.body.ok, true)
  assert.equal(r1.body.mode, 'fill')

  const r2 = await postJson({ recipient: '错人测试', message: '不要发', mode: 'send' })
  assert.equal(r2.status, 409)
  assert.equal(r2.body.ok, false)
  assert.equal(r2.body.headerMismatch, true)
  assert.equal(calls.length, 2)
  db.close()
})

test('零依赖邮箱工具（配置自动识别/MIME解码/list+search+read/mail_confirm/HTTP /jarvis/mail/*）', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mail-tools-'))
  const cfgFile = path.join(tmpBase, 'mail-config.json')
  try {
    // 1) 白名单与服务商自动识别 + 脱敏不暴露授权码
    assert.equal(isAllowedChatTool('mail_list'), true)
    assert.equal(isAllowedChatTool('mail_search'), true)
    assert.equal(isAllowedChatTool('mail_read'), true)

    const saved = upsertMailAccount({ email: 'demo@qq.com', authCode: 'secret-qq-auth-16', displayName: '测试君' }, cfgFile)
    assert.equal(saved.configured, true)
    assert.equal(saved.accounts.length, 1)
    assert.equal(saved.accounts[0].imapHost, 'imap.qq.com')
    assert.equal(saved.accounts[0].smtpHost, 'smtp.qq.com')
    assert.equal(saved.accounts[0].hasAuthCode, true)
    assert.equal(saved.accounts[0].authCode, undefined, '对外返回的脱敏配置严禁包含明文 authCode')

    // 2) RFC 2047 中文主题解码 + multipart MIME 邮件与附件解析
    const b64Subj = Buffer.from('季度统计报告审阅', 'utf8').toString('base64')
    assert.equal(decodeMimeWords(`=?UTF-8?B?${b64Subj}?=`), '季度统计报告审阅')

    const b64Body = Buffer.from('你好，附件是本季度统计报告，请查收。', 'utf8').toString('base64')
    const rawMime = [
      `From: =?UTF-8?B?${Buffer.from('张教授', 'utf8').toString('base64')}?= <prof@univ.edu>`,
      'To: demo@qq.com',
      `Subject: =?UTF-8?B?${b64Subj}?=`,
      'Date: Thu, 31 Dec 2026 08:00:00 +0800',
      'Content-Type: multipart/mixed; boundary="BOUND42"',
      '',
      '--BOUND42',
      'Content-Type: text/plain; charset="UTF-8"',
      'Content-Transfer-Encoding: base64',
      '',
      b64Body,
      '--BOUND42',
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      'JVBERi0xLjQK',
      '--BOUND42--'
    ].join('\r\n')

    const parsedMime = parseMimeMessage(rawMime)
    assert.equal(parsedMime.subject, '季度统计报告审阅')
    assert.ok(parsedMime.from.includes('张教授'))
    assert.ok(parsedMime.text.includes('本季度统计报告'))
    assert.equal(parsedMime.attachments.length, 1)
    assert.equal(parsedMime.attachments[0].filename, 'report.pdf')

    // 3) 3 个只读工具（mail_list / mail_search / mail_read）全链路测试
    const fakeImap = () => ({
      async connect() {},
      async login() {},
      async selectFolder() { return { totalInBox: 2 } },
      async selectFolderWritable() { return { totalInBox: 2 } },
      async searchUids(crit) { return crit === 'UNSEEN' ? [102] : [101, 102] },
      async fetchHeaders(uids) {
        return uids.map((uid) => ({
          uid,
          unread: uid === 102,
          internalDate: '31-Dec-2026 08:00:00 +0800',
          literalText: uid === 102
            ? `From: prof@univ.edu\r\nTo: demo@qq.com\r\nSubject: =?UTF-8?B?${b64Subj}?=\r\nDate: Thu, 31 Dec 2026 08:00:00 +0800\r\n`
            : 'From: billing@cloud.com\r\nTo: demo@qq.com\r\nSubject: Monthly Invoice\r\nDate: Wed, 30 Dec 2026 09:00:00 +0800\r\n'
        }))
      },
      async fetchFullMessage(uid) {
        return uid === 102 ? { uid: 102, unread: true, literalText: rawMime } : null
      },
      async close() {}
    })

    const mailTools = buildJarvisMailTools({ configFile: cfgFile, imapFactory: fakeImap })
    const byName = Object.fromEntries(mailTools.map((t) => [t.name, t]))

    const listRes = await byName.mail_list.execute({ onlyUnread: true })
    assert.equal(listRes.ok, true)
    assert.equal(listRes.unreadTotal, 1)
    assert.equal(listRes.messages[0].uid, 102)
    assert.equal(listRes.messages[0].subject, '季度统计报告审阅')

    const searchRes = await byName.mail_search.execute({ query: '统计报告' })
    assert.equal(searchRes.ok, true)
    assert.equal(searchRes.count, 1)
    assert.equal(searchRes.messages[0].uid, 102)

    const readRes = await byName.mail_read.execute({ uid: 102 })
    assert.equal(readRes.ok, true)
    assert.ok(readRes.text.includes('本季度统计报告'))
    assert.equal(readRes.attachments[0].filename, 'report.pdf')

    // 4) mail_confirm 草案解析与缺字段降级 clarify
    const mailDraftOk = parseJarvisChatReply(JSON.stringify({
      decision: 'mail_confirm',
      reply: '已起草回复给张教授的邮件，请在确认卡核对后发送。',
      speech: '邮件草稿准备好了，您确认一下就可以发。',
      mailDraft: { to: 'prof@univ.edu', subject: 'Re: 季度统计报告审阅', body: '张教授您好，报告已收到。' }
    }), SAMPLE_CATALOG)
    assert.equal(mailDraftOk.decision, 'mail_confirm')
    assert.equal(mailDraftOk.draft, null)
    assert.equal(mailDraftOk.mailDraft.to, 'prof@univ.edu')

    const mailDraftBad = parseJarvisChatReply(JSON.stringify({
      decision: 'mail_confirm',
      reply: '请问收件人邮箱是？',
      mailDraft: { to: '', subject: '测试', body: '正文' }
    }), SAMPLE_CATALOG)
    assert.equal(mailDraftBad.decision, 'clarify')

    // 5) executeSendEmail 与 HTTP /jarvis/mail/config + /jarvis/mail/send 契约
    const sentPayloads = []
    const sendRes = await executeSendEmail({
      to: 'prof@univ.edu',
      subject: '回复报告',
      body: '已查收，谢谢！',
      configFile: cfgFile,
      smtpSend: async (p) => { sentPayloads.push(p) }
    })
    assert.equal(sendRes.ok, true)
    assert.equal(sendRes.from, 'demo@qq.com')
    assert.equal(sentPayloads.length, 1)
    assert.ok(sentPayloads[0].rawMime.includes('Content-Type: text/plain; charset="UTF-8"'))

    const db = openHubDb()
    const handler = createHttpHandler({
      db,
      mailConfigFile: cfgFile,
      sendEmail: async (reqObj) => ({ ok: true, from: 'demo@qq.com', to: [reqObj.to], subject: reqObj.subject })
    })
    const reqHttp = async (method, sub, bodyObj) => {
      const req = bodyObj !== undefined ? Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')]) : Readable.from([])
      req.method = method
      req.url = `${API_PREFIX}${sub}`
      req.headers = { 'content-type': 'application/json' }
      let status = 0
      let raw = ''
      const res = {
        writeHead(code) { status = code },
        end(chunk) { if (chunk) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) }
      }
      await handler(req, res)
      return { status, body: JSON.parse(raw) }
    }

    const cfgGet = await reqHttp('GET', '/jarvis/mail/config')
    assert.equal(cfgGet.status, 200)
    assert.equal(cfgGet.body.configured, true)
    assert.equal(cfgGet.body.accounts[0].email, 'demo@qq.com')

    const httpSend = await reqHttp('POST', '/jarvis/mail/send', {
      to: 'prof@univ.edu',
      subject: '测试主题',
      body: '测试正文'
    })
    assert.equal(httpSend.status, 200)
    assert.equal(httpSend.body.ok, true)
    db.close()
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('个人收支账本（SQLite/支付宝XML/微信支付消息/官方CSV去重/Obsidian月报/HTTP /jarvis/finance/*）', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fin-tools-'))
  const dbFile = path.join(tmpBase, 'finance.sqlite')
  const vaultDir = path.join(tmpBase, 'vault')
  fs.mkdirSync(vaultDir, { recursive: true })
  try {
    // 1) 白名单
    for (const tn of ['finance_record', 'finance_summary', 'finance_account', 'finance_sync']) {
      assert.equal(isAllowedChatTool(tn), true)
    }

    // 2) 支付宝账单 XML 解析（支出、收益、自动跳过交易关闭）
    const aliXml = `<?xml version="1.0" encoding="UTF-8"?><hierarchy>
      <node resource-id="com.alipay.mobile.bill.list:id/month_num" text="12" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/bill_list_statistics" text="支出 ￥1,425.07    收入 ￥0.21" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billName" text="鱼你在一起(卜蜂中心店)外卖订单" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billAmount" text="-25.80" content-desc="支出25.80元" />
      <node resource-id="com.alipay.mobile.bill.list:id/categoryTextView" text="餐饮美食" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/timeInfo1" text="今天" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/timeInfo2" text="11:39" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billName" text="余额宝-收益发放" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billAmount" text="0.21" content-desc="0.21" />
      <node resource-id="com.alipay.mobile.bill.list:id/categoryTextView" text="投资理财" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/timeInfo1" text="今天" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/timeInfo2" text="06:06" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billName" text="取消的订单" content-desc="" />
      <node resource-id="com.alipay.mobile.bill.list:id/billAmount" text="-88.00" content-desc="支出88.00元" />
      <node resource-id="com.alipay.mobile.bill.list:id/billStatus" text="交易关闭" content-desc="" />
    </hierarchy>`
    const parsedAli = parseAlipayBillsXml(aliXml, Date.parse('2026-12-31T16:00:00+08:00'))
    assert.equal(parsedAli.items.length, 2, '交易关闭应自动跳过')
    assert.equal(parsedAli.items[0].direction, 'expense')
    assert.equal(parsedAli.items[0].amount, 25.8)
    assert.equal(parsedAli.items[1].direction, 'income')
    assert.equal(parsedAli.items[1].amount, 0.21)

    // 3) 微信支付消息解析
    const wxMsg = parseWechatPayMessage({
      localId: 9001,
      time: Date.parse('2026-12-31T12:15:00+08:00'),
      content: '[卡片] 微信支付凭证\n付款金额：¥18.50\n收款方：瑞幸咖啡\n支付方式：零钱'
    })
    assert.ok(wxMsg)
    assert.equal(wxMsg.direction, 'expense')
    assert.equal(wxMsg.amount, 18.5)
    assert.equal(wxMsg.title, '瑞幸咖啡')
    assert.equal(wxMsg.category, '餐饮美食')

    // 4) 官方微信 CSV 解析
    const nowD = new Date()
    const curYm = `${nowD.getFullYear()}-${String(nowD.getMonth() + 1).padStart(2, '0')}`
    const csvText = [
      '微信支付账单明细',
      '----------------------',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号',
      `${curYm}-01 19:20:00,商户消费,盒马鲜生,生鲜水果,支出,¥66.40,零钱,支付成功,4200001234567890`
    ].join('\n')
    const csvParsed = parseOfficialBillCsv(csvText, '微信支付账单.csv')
    assert.equal(csvParsed.ok, true)
    assert.equal(csvParsed.items.length, 1)
    assert.equal(csvParsed.items[0].amount, 66.4)
    assert.equal(csvParsed.items[0].sourceRef, 'wechat_csv:4200001234567890')

    // 5) 4 个账本工具端到端：校准余额 -> 记账/撤销 -> 全渠道同步去重 -> 汇总导出 Obsidian
    const csvFile = path.join(tmpBase, '微信支付账单_test.csv')
    fs.writeFileSync(csvFile, csvText, 'utf8')

    const tools = buildJarvisFinanceTools({
      dbPath: dbFile,
      obsidianVaultPath: vaultDir,
      adbPath: 'fake-adb',
      runAdb: async (args) => {
        if (args[0] === 'devices') return { stdout: 'List of devices attached\n192.168.31.229:43135 device\n', stderr: '' }
        if (args.includes('dumpsys') && args.includes('policy')) return { stdout: 'showing=false\nscreenState=SCREEN_STATE_ON\n', stderr: '' }
        if (args.includes('cat') && args.includes('/sdcard/dsh_alipay_bills.xml')) return { stdout: aliXml, stderr: '' }
        return { stdout: 'OK\n', stderr: '' }
      },
      wechatReader: {
        async getPayMessages() {
          return {
            ok: true,
            messages: [{
              localId: 9001,
              time: Date.parse(`${curYm}-01T12:15:00+08:00`),
              content: '[卡片] 微信支付凭证\n付款金额：¥18.50\n收款方：瑞幸咖啡\n支付方式：零钱'
            }]
          }
        }
      }
    })
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]))

    const calRes = await byName.finance_account.execute({ action: 'set_balance', account: '微信', balance: 1000 })
    assert.equal(calRes.ok, true)

    const addRes = await byName.finance_record.execute({ direction: 'expense', amount: 12, title: '地铁通勤', account: '微信' })
    assert.equal(addRes.ok, true)
    assert.equal(addRes.accounts.find((a) => a.id === 'wechat').balance, 988)

    const delRes = await byName.finance_record.execute({ action: 'delete', id: addRes.transaction.id })
    assert.equal(delRes.ok, true)

    const sync1 = await byName.finance_sync.execute({ csvFilePath: csvFile, pages: 1, syncToObsidian: true })
    assert.equal(sync1.ok, true)
    assert.equal(sync1.sources.wechat.added, 1)
    assert.equal(sync1.sources.alipay.added, 2)
    assert.equal(sync1.sources.csv.added, 1)
    assert.equal(sync1.totalAdded, 4)
    assert.ok(sync1.obsidian && sync1.obsidian.ok && fs.existsSync(path.join(vaultDir, sync1.obsidian.path)), '应生成 Obsidian 月度账单笔记')

    // 重复同步必须 100% 去重（新增 0 笔）
    const sync2 = await byName.finance_sync.execute({ csvFilePath: csvFile, pages: 1 })
    assert.equal(sync2.ok, true)
    assert.equal(sync2.totalAdded, 0, '重复同步必须严格去重')

    // 6) HTTP /jarvis/finance/summary 与 /jarvis/finance/webhook 契约
    const db = openHubDb()
    const handler = createHttpHandler({ db, financeDbPath: dbFile })
    const callHttp = async (method, sub, bodyObj, headers = {}) => {
      const req = bodyObj !== undefined ? Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')]) : Readable.from([])
      req.method = method
      req.url = `${API_PREFIX}${sub}`
      req.headers = { 'content-type': 'application/json', ...headers }
      let status = 0
      let raw = ''
      const res = {
        writeHead(code) { status = code },
        end(chunk) { if (chunk) raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk) }
      }
      await handler(req, res)
      return { status, body: JSON.parse(raw) }
    }

    const sumHttp = await callHttp('GET', `/jarvis/finance/summary?month=${curYm}`)
    assert.equal(sumHttp.status, 200)
    assert.equal(sumHttp.body.txCount, 4)

    const whBad = await callHttp('POST', '/jarvis/finance/webhook', { text: '支付宝支出 9.90元' }, { 'x-dsh-finance-token': 'wrong' })
    assert.equal(whBad.status, 401)

    const whOk = await callHttp('POST', '/jarvis/finance/webhook', { text: '支付宝消费 9.90元 蜜雪冰城', ref: 'wh-1' }, { 'x-dsh-finance-token': sync1.webhookToken })
    assert.equal(whOk.status, 200)
    assert.equal(whOk.body.ok, true)
    assert.equal(whOk.body.transaction.amount, 9.9)
    db.close()
  } finally {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

test('parseMdnsAdbPacket 正确解析无线 ADB mDNS SRV/A/TXT 记录与压缩指针', () => {
  const enc = (name) => {
    const parts = name.split('.').filter(Boolean)
    return Buffer.concat([...parts.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, 'utf8')])), Buffer.from([0])])
  }
  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2) // response
  header.writeUInt16BE(3, 6) // ANCOUNT = 3 (SRV + A + TXT)

  const svcName = enc('adb-9e170af9-JbdhOj._adb-tls-connect._tcp.local')
  const hostName = enc('Android.local')

  // SRV record (type=33, port=42285, target=Android.local)
  const srvRdata = Buffer.concat([Buffer.from([0, 0, 0, 0, (42285 >> 8) & 0xff, 42285 & 0xff]), hostName])
  const srvMeta = Buffer.alloc(10)
  srvMeta.writeUInt16BE(33, 0)
  srvMeta.writeUInt16BE(1, 2)
  srvMeta.writeUInt32BE(120, 4)
  srvMeta.writeUInt16BE(srvRdata.length, 8)

  // A record (type=1, 192.168.31.229)
  const aRdata = Buffer.from([192, 168, 31, 229])
  const aMeta = Buffer.alloc(10)
  aMeta.writeUInt16BE(1, 0)
  aMeta.writeUInt16BE(1, 2)
  aMeta.writeUInt32BE(120, 4)
  aMeta.writeUInt16BE(4, 8)

  // TXT record (type=16, name=24129PN74C, given_name=Xiaomi 15) using compression pointer to offset 12
  const t1 = Buffer.from('name=24129PN74C', 'utf8')
  const t2 = Buffer.from('given_name=Xiaomi 15', 'utf8')
  const txtRdata = Buffer.concat([Buffer.from([t1.length]), t1, Buffer.from([t2.length]), t2])
  const txtMeta = Buffer.alloc(10)
  txtMeta.writeUInt16BE(16, 0)
  txtMeta.writeUInt16BE(1, 2)
  txtMeta.writeUInt32BE(120, 4)
  txtMeta.writeUInt16BE(txtRdata.length, 8)

  const pkt = Buffer.concat([
    header,
    svcName, srvMeta, srvRdata,
    hostName, aMeta, aRdata,
    Buffer.from([0xc0, 0x0c]), txtMeta, txtRdata
  ])

  const parsed = parseMdnsAdbPacket(pkt, '192.168.31.1')
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].endpoint, '192.168.31.229:42285')
  assert.equal(parsed[0].ip, '192.168.31.229')
  assert.equal(parsed[0].port, 42285)
  assert.equal(parsed[0].name, '24129PN74C')
  assert.equal(parsed[0].givenName, 'Xiaomi 15')
})

test('findOcrTapTarget 与 parseWechatWalletOcr 支持 WinRT 合并行与零钱通收益率共存解析', () => {
  // 1) 底部导航栏「微信 通讯录 发现 我」被 OCR 合并成一行时，词级 BoundingRect 精准定位「我」
  const mergedBottom = [{
    text: '微 信 通 讯 录 发 现 我',
    x1: 90, y1: 2510, x2: 1090, y2: 2555,
    words: [
      { text: '微', x1: 90, y1: 2510, x2: 130, y2: 2555 },
      { text: '信', x1: 135, y1: 2510, x2: 175, y2: 2555 },
      { text: '通', x1: 380, y1: 2510, x2: 420, y2: 2555 },
      { text: '讯', x1: 425, y1: 2510, x2: 465, y2: 2555 },
      { text: '录', x1: 470, y1: 2510, x2: 510, y2: 2555 },
      { text: '发', x1: 710, y1: 2510, x2: 750, y2: 2555 },
      { text: '现', x1: 755, y1: 2510, x2: 795, y2: 2555 },
      { text: '我', x1: 1040, y1: 2510, x2: 1090, y2: 2555 }
    ]
  }]
  const meBox = findOcrTapTarget(mergedBottom, '我', { minY: 1950 })
  assert.ok(meBox)
  assert.equal(meBox.x1, 1040)
  assert.equal(meBox.x2, 1090)

  // 2) 服务页绿色卡「收付款 钱包」合并成一行时，精准切出右侧「钱包」坐标并读出零钱
  const svcLines = [
    {
      text: '收 付 款 钱 包',
      x1: 220, y1: 420, x2: 920, y2: 470,
      words: [
        { text: '收', x1: 220, y1: 420, x2: 260, y2: 470 },
        { text: '付', x1: 265, y1: 420, x2: 305, y2: 470 },
        { text: '款', x1: 310, y1: 420, x2: 350, y2: 470 },
        { text: '钱', x1: 830, y1: 420, x2: 875, y2: 470 },
        { text: '包', x1: 880, y1: 420, x2: 920, y2: 470 }
      ]
    },
    { text: '¥ 402 · 91', x1: 780, y1: 500, x2: 960, y2: 545 }
  ]
  const svcParsed = parseWechatWalletOcr(svcLines)
  assert.equal(svcParsed.ok, true)
  assert.equal(svcParsed.page, 'services')
  assert.equal(svcParsed.balance, 402.91)
  assert.equal(svcParsed.walletAnchor.x1, 830)

  // 3) 钱包内页：零钱通与「收益率1.45%」粘在同一行时，自动剔除百分比并正确累加零钱 + 零钱通
  const walletLines = [
    { text: '零 钱 ¥ 402 · 91', x1: 120, y1: 420, x2: 1080, y2: 475 },
    { text: '零 钱 通 收 益 率 1 · 45 % ¥ 5 ， 200 · 50', x1: 120, y1: 590, x2: 1080, y2: 645 }
  ]
  const walletParsed = parseWechatWalletOcr(walletLines)
  assert.equal(walletParsed.ok, true)
  assert.equal(walletParsed.page, 'wallet')
  assert.equal(walletParsed.lingqian, 402.91)
  assert.equal(walletParsed.lingqiantong, 5200.5)
  assert.equal(walletParsed.balance, 5603.41)
})
