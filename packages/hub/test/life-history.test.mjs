import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildJarvisLifeHistoryTools,
  deleteMusicPlay,
  deleteTakeoutOrder,
  extractMusicPlayFromToolOutcome,
  isAllowedChatTool,
  openLifeHistoryDb,
  queryMusicHistory,
  queryTakeoutHistory,
  recordMusicPlay,
  recordTakeoutOrder,
  runJarvisChat,
  syncMusicRecentFromPlayerState
} from '../lib/jarvis-chat.js'

test('music_plays: 记录、90秒内防重、检索排行与删除', () => {
  const db = openLifeHistoryDb(':memory:')
  try {
    const t0 = 1_760_000_000_000
    const r1 = recordMusicPlay(db, {
      uid: 'netease:1001',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      source: 'netease',
      playedAt: t0
    })
    assert.equal(r1.ok, true)
    assert.equal(r1.deduped, false)

    // 30 秒内同一首歌自动去重
    const rDup = recordMusicPlay(db, {
      uid: 'netease:1001',
      title: '晴天',
      artists: ['周杰伦'],
      source: 'netease',
      playedAt: t0 + 30_000
    })
    assert.equal(rDup.ok, true)
    assert.equal(rDup.deduped, true)
    assert.equal(rDup.id, r1.id)

    // 5 分钟后再播一次应计为新一次播放
    const r2 = recordMusicPlay(db, {
      uid: 'netease:1001',
      title: '晴天',
      artists: ['周杰伦'],
      source: 'netease',
      playedAt: t0 + 300_000
    })
    assert.equal(r2.deduped, false)

    const r3 = recordMusicPlay(db, {
      uid: 'qq:2002',
      title: '稻香',
      artists: '周杰伦',
      source: 'qq',
      playedAt: t0 + 400_000
    })
    assert.equal(r3.ok, true)

    const stats = queryMusicHistory(db, { nowMs: t0 + 500_000 })
    assert.equal(stats.totalPlays, 3)
    assert.equal(stats.recent[0].title, '稻香')
    assert.equal(stats.topTracks[0].title, '晴天')
    assert.equal(stats.topTracks[0].playCount, 2)
    assert.equal(stats.topArtists[0].artists, '周杰伦')
    assert.equal(stats.topArtists[0].playCount, 3)

    const searched = queryMusicHistory(db, { query: '晴天', source: 'netease' })
    assert.equal(searched.totalPlays, 2)

    const del = deleteMusicPlay(db, r3.id)
    assert.equal(del.ok, true)
    assert.equal(queryMusicHistory(db).totalPlays, 2)
  } finally {
    db.close()
  }
})

test('syncMusicRecentFromPlayerState: 增量同步 dsh-music state.json 且幂等不重复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lh-music-'))
  const stateFile = path.join(dir, 'state.json')
  const updatedAt = Date.now()
  fs.writeFileSync(stateFile, JSON.stringify({
    updatedAt,
    recent: [
      { uid: 'netease:555', name: '夜曲', artists: ['周杰伦'], album: '十一月的萧邦', source: 'netease' },
      { uid: 'bilibili:777', name: 'Lo-Fi Study', artists: ['Chill'], source: 'bilibili' }
    ]
  }), 'utf8')

  const db = openLifeHistoryDb(':memory:')
  try {
    const first = syncMusicRecentFromPlayerState(db, { musicStatePath: stateFile })
    assert.equal(first.synced, 2)
    assert.equal(queryMusicHistory(db).totalPlays, 2)

    // 再次同步应跳过（updatedAt 未变化）
    const second = syncMusicRecentFromPlayerState(db, { musicStatePath: stateFile })
    assert.equal(second.synced, 0)
    assert.equal(second.skipped, true)
    assert.equal(queryMusicHistory(db).totalPlays, 2)
  } finally {
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('takeout_orders: 记录、10分钟内同店更新合并、常点统计与删除', () => {
  const db = openLifeHistoryDb(':memory:')
  try {
    const t0 = 1_760_000_000_000
    const o1 = recordTakeoutOrder(db, {
      platform: '淘宝闪购',
      shop: '瑞幸咖啡',
      items: '生椰拿铁',
      price: 9.9,
      notes: '少冰不另加糖',
      orderedAt: t0
    })
    assert.equal(o1.ok, true)
    assert.equal(o1.updated, false)

    // 3 分钟内同店更新价格与菜品（不重复建两条）
    const o1Upd = recordTakeoutOrder(db, {
      platform: '淘宝闪购',
      shop: '瑞幸咖啡',
      items: '生椰拿铁、丝绒拿铁',
      price: 19.8,
      orderedAt: t0 + 180_000
    })
    assert.equal(o1Upd.ok, true)
    assert.equal(o1Upd.updated, true)
    assert.equal(o1Upd.id, o1.id)
    assert.equal(o1Upd.price, 19.8)

    // 隔天再点一次
    const o2 = recordTakeoutOrder(db, {
      platform: '淘宝闪购',
      shop: '瑞幸咖啡',
      items: '酱香拿铁',
      price: 14.9,
      orderedAt: t0 + 86_400_000
    })
    assert.equal(o2.updated, false)

    const o3 = recordTakeoutOrder(db, {
      platform: '美团',
      shop: '鱼你在一起',
      items: '热炝酸菜鱼',
      price: 32.5,
      notes: '不要香菜',
      orderedAt: t0 + 90_000_000
    })
    assert.equal(o3.ok, true)

    const res = queryTakeoutHistory(db, { nowMs: t0 + 100_000_000 })
    assert.equal(res.totalOrders, 3)
    assert.equal(res.totalSpent, 67.2)
    assert.equal(res.topShops[0].shop, '瑞幸咖啡')
    assert.equal(res.topShops[0].orderCount, 2)
    assert.equal(res.recent[0].shop, '鱼你在一起')

    const mtOnly = queryTakeoutHistory(db, { platform: '美团' })
    assert.equal(mtOnly.totalOrders, 1)

    const del = deleteTakeoutOrder(db, o3.id)
    assert.equal(del.ok, true)
    assert.equal(queryTakeoutHistory(db).totalOrders, 2)
  } finally {
    db.close()
  }
})

test('buildJarvisLifeHistoryTools: schema 合规（单类型字符串）且白名单放行', () => {
  assert.equal(isAllowedChatTool('music_history'), true)
  assert.equal(isAllowedChatTool('takeout_history'), true)

  const tools = buildJarvisLifeHistoryTools({ dbPath: ':memory:' })
  assert.equal(tools.length, 2)
  for (const t of tools) {
    assert.equal(typeof t.parameters.type, 'string')
    for (const prop of Object.values(t.parameters.properties || {})) {
      assert.equal(typeof prop.type, 'string', `工具 ${t.name} 参数 type 必须是单个字符串`)
    }
  }
})

test('extractMusicPlayFromToolOutcome & runJarvisChat: 调 dsh_music 播歌自动落盘 life-history.sqlite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lh-chat-'))
  const dbPath = path.join(dir, 'life-history.sqlite')
  try {
    assert.equal(extractMusicPlayFromToolOutcome({ action: 'pause' }, { ok: true }), null)
    const extracted = extractMusicPlayFromToolOutcome(
      { action: 'play', query: '七里香' },
      { ok: true, track: { uid: 'netease:888', name: '七里香', artists: ['周杰伦'], source: 'netease' } }
    )
    assert.equal(extracted.title, '七里香')

    let turn = 0
    const fakeLlm = {
      async prepareCall(opts) {
        return {
          config: { provider: opts.provider, model: opts.model },
          async *stream() {
            turn += 1
            if (turn === 1) {
              yield {
                type: 'block-end',
                index: 0,
                block: {
                  type: 'tool-call',
                  id: 'call-music-1',
                  name: 'dsh_music',
                  arguments: JSON.stringify({ action: 'play', query: '七里香' })
                }
              }
            } else {
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  decision: 'answer',
                  reply: '已为你播放周杰伦的《七里香》。',
                  speech: '好呀，这就给你放七里香。'
                })
              }
            }
          }
        }
      }
    }

    const fakeMusicTool = {
      name: 'dsh_music',
      description: 'play music',
      parameters: { type: 'object', properties: { action: { type: 'string' }, query: { type: 'string' } } },
      async execute() {
        return {
          ok: true,
          track: { uid: 'netease:888', name: '七里香', artists: ['周杰伦'], album: '七里香', source: 'netease' }
        }
      }
    }

    const res = await runJarvisChat({
      llm: fakeLlm,
      modelRoute: { provider: 'deepseek', model: 'deepseek-chat' },
      tools: [fakeMusicTool],
      lifeHistoryDbPath: dbPath,
      messages: [{ role: 'user', text: '放一首七里香' }]
    })
    assert.equal(res.ok, true)
    assert.equal(res.decision, 'answer')

    const db = openLifeHistoryDb(dbPath)
    try {
      const hist = queryMusicHistory(db)
      assert.equal(hist.totalPlays, 1)
      assert.equal(hist.recent[0].title, '七里香')
      assert.equal(hist.recent[0].artists, '周杰伦')
      assert.equal(hist.recent[0].trigger, 'dsh_music:play')
    } finally {
      db.close()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
