import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(__dirname, '../client.js'), 'utf8').replace(/\r\n/g, '\n')

// Extract stripJarvisModelMultiplier, resolveJarvisProviderIconKey and renderJarvisProviderIcon from client.js
const fnMatch = src.match(/function stripJarvisModelMultiplier\([\s\S]*?\n              function renderJarvisProviderIcon\([\s\S]*?\n              \}/)
assert.ok(fnMatch, 'should define stripJarvisModelMultiplier, resolveJarvisProviderIconKey and renderJarvisProviderIcon')

const h = (type, props, ...children) => ({ type, props: props || {}, children })
const ctx = vm.createContext({ h })
vm.runInContext(fnMatch[0], ctx)

const { stripJarvisModelMultiplier, resolveJarvisProviderIconKey, renderJarvisProviderIcon } = ctx

// Multiplier suffix stripping
assert.equal(stripJarvisModelMultiplier('DeepSeek-V3.1 (0.5x)'), 'DeepSeek-V3.1')
assert.equal(stripJarvisModelMultiplier('GLM-5（2×）'), 'GLM-5')
assert.equal(stripJarvisModelMultiplier('Kimi-K2 · 1.5x'), 'Kimi-K2')
assert.equal(stripJarvisModelMultiplier('Qwen3.8-Flash [0.2x]'), 'Qwen3.8-Flash')
assert.equal(stripJarvisModelMultiplier('HY4 1x'), 'HY4')
assert.equal(stripJarvisModelMultiplier('Claude Sonnet 4 - 3×'), 'Claude Sonnet 4')
assert.equal(stripJarvisModelMultiplier('Model 0.5倍'), 'Model')
assert.equal(stripJarvisModelMultiplier('Model x2'), 'Model')
assert.equal(stripJarvisModelMultiplier('agy@gemini-2.5-pro'), 'gemini-2.5-pro')
assert.equal(stripJarvisModelMultiplier('gpt-5-codex'), 'gpt-5-codex')
assert.equal(stripJarvisModelMultiplier('deepseek-v3'), 'deepseek-v3')
assert.equal(stripJarvisModelMultiplier('model-2x'), 'model-2x')

// ACP / Agent detection
assert.equal(resolveJarvisProviderIconKey('agy', 'gemini-2.5-pro', ''), 'antigravity')
assert.equal(resolveJarvisProviderIconKey('Antigravity', 'claude-sonnet-4', ''), 'antigravity')
assert.equal(resolveJarvisProviderIconKey('ACP', 'agy@gemini-2.5-pro', ''), 'antigravity')
assert.equal(resolveJarvisProviderIconKey('codex', 'gpt-5-codex', ''), 'codex')
assert.equal(resolveJarvisProviderIconKey('Codex', 'o3-mini', ''), 'codex')

// DSH native model / provider detection
assert.equal(resolveJarvisProviderIconKey('DSH', 'deepseek-chat', 'deepseek'), 'deepseek')
assert.equal(resolveJarvisProviderIconKey('DSH', 'deepseek-reasoner', 'deepseek-account'), 'deepseek')
assert.equal(resolveJarvisProviderIconKey('DSH', 'hy4', ''), 'hunyuan')
assert.equal(resolveJarvisProviderIconKey('DSH', 'hy-4-preview', ''), 'hunyuan')
assert.equal(resolveJarvisProviderIconKey('DSH', 'hunyuan-turbos', 'tencent'), 'hunyuan')
assert.equal(resolveJarvisProviderIconKey('DSH', 'glm-4.5', ''), 'glm')
assert.equal(resolveJarvisProviderIconKey('DSH', 'chatglm-turbo', 'zhipu'), 'glm')
assert.equal(resolveJarvisProviderIconKey('DSH', 'custom-model', 'zai'), 'glm')
assert.equal(resolveJarvisProviderIconKey('DSH', 'kimi-k2', ''), 'kimi')
assert.equal(resolveJarvisProviderIconKey('DSH', 'moonshot-v1-8k', 'moonshot'), 'kimi')
assert.equal(resolveJarvisProviderIconKey('DSH', 'qwen3.8-flash', ''), 'qwen')
assert.equal(resolveJarvisProviderIconKey('DSH', 'qwq-32b', 'dashscope'), 'qwen')
assert.equal(resolveJarvisProviderIconKey('DSH', 'gpt-4o', 'openai'), 'codex')
assert.equal(resolveJarvisProviderIconKey('DSH', 'llama-3', 'ollama'), '')

// Official SVG icon rendering for all 7 brands
for (const key of ['antigravity', 'codex', 'deepseek', 'hunyuan', 'glm', 'kimi', 'qwen']) {
  const node = renderJarvisProviderIcon(key)
  assert.ok(node && node.type === 'svg', `expected svg icon for ${key}`)
  assert.equal(node.props.viewBox, '0 0 24 24', `expected 24x24 viewBox for ${key}`)
  assert.match(node.props.className, new RegExp(`dtb-jarvis-run-icon-${key}`))
  assert.ok(node.children.length > 0, `expected svg shapes for ${key}`)
}
assert.equal(renderJarvisProviderIcon(''), null)
assert.equal(renderJarvisProviderIcon('unknown'), null)

// Ensure jLiveRuns does NOT blindly tag non-ACP brainAcpRuns rows as 'ACP'
assert.ok(
  src.includes("tag: rm.isAcp ? 'ACP' : (rm.agent || '运行中')"),
  'jLiveRuns primary loop must derive tag from rm.isAcp'
)
assert.ok(
  src.includes("tag: rmA.isAcp ? 'ACP' : (rmA.agent || '运行中')"),
  'jLiveRuns brainAcpRuns loop must derive tag from rmA.isAcp'
)
assert.ok(
  !src.includes("tag: acpRow && acpRow.running ? 'ACP' : '运行中'"),
  'legacy buggy ACP tag expression must be removed'
)

console.log('PASS: brain-jarvis-provider-icons (7 official icons)')
