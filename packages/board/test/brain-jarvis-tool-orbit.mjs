import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const src = fs.readFileSync(path.join(__dirname, '../client.js'), 'utf8').replace(/\r\n/g, '\n')

// 1. Cold-start localStorage cache + backoff retry for /api/v1/tools
assert.ok(
  src.includes("localStorage.getItem('dsh.my-taskboard.jarvisTools.v1')"),
  'jarvisToolItems must hydrate from localStorage on cold start'
)
assert.ok(
  src.includes("localStorage.setItem('dsh.my-taskboard.jarvisTools.v1'"),
  'jarvisToolItems must persist fetched tools to localStorage'
)
assert.ok(
  src.includes('var toolRetryDelays = [2000, 4000, 8000, 15000]'),
  'fetchJarvisTools must retry with backoff when cold-start returns < 12 tools or fails'
)

// 2. Track 1 decorative sub-tiles must NOT be double Z-culled by outer tp.z
const track1Start = src.indexOf('// ── 第一排轨道（1.24R~1.36R）')
assert.ok(track1Start > 0, 'should locate Track 1 rendering block')
const track1Block = src.slice(track1Start, track1Start + 2800)

assert.ok(
  track1Block.includes('var tpInPass = frontOnly ? (tp.z <= 0.02) : (tp.z > 0.02)'),
  'Track 1 should compute tpInPass without early-continuing before ornBlend sub-tiles'
)
assert.ok(
  track1Block.includes('var subSpan = tSlotSpan / subN'),
  'Track 1 ornBlend sub-tiles should divide full tSlotSpan uniformly without wide inter-slot gaps'
)
assert.ok(
  !track1Block.includes('var subSpan = (ta1 - ta0) / subN'),
  'legacy uneven (ta1 - ta0) / subN spacing should be removed'
)

console.log('PASS: brain-jarvis-tool-orbit')
