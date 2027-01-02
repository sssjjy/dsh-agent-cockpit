#!/usr/bin/env node
/**
 * 构建 dsh-agent-cockpit/client.js（DSH Web Shell 标准 ModuleLoader 线格式）。
 *
 * 将 packages/board/client.js、packages/memory/lib/client.js 与 packages/obsidian/lib/client.js
 * 合并包装进单个 `window.__ModuleLoader__.load({ id: "dsh-agent-cockpit", factory(require) { ... } })`，
 * 避免出现 "loaded without registering"，同时保留各子模块的 apply / inject / en / zh。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform === 'win32') {
  const curTmp = String(process.env.TEMP || process.env.TMP || '')
  if (!curTmp || /\\windows\\temp\b/i.test(curTmp)) {
    const userTmp = path.join(os.homedir(), 'AppData', 'Local', 'Temp')
    if (fs.existsSync(userTmp)) {
      process.env.TEMP = userTmp
      process.env.TMP = userTmp
    }
  }
}

const esbuild = await import('esbuild')

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const PLUGIN_ID = PKG.name

const BOARD_SRC = path.join(ROOT, 'packages', 'board', 'client.js')
const MEMORY_SRC = path.join(ROOT, 'packages', 'memory', 'lib', 'client.js')
const OBSIDIAN_SRC = path.join(ROOT, 'packages', 'obsidian', 'lib', 'client.js')
const UI_KIT_SRC = path.join(ROOT, 'lib', 'ui-kit.mjs')
const OUT_FILE = path.join(ROOT, 'client.js')
const NO_MINIFY = process.argv.includes('--no-minify')

function rewriteLoaderCall(code, label, kind) {
  const marker = 'window.__ModuleLoader__.load('
  const idx = code.indexOf(marker)
  if (idx < 0) {
    throw new Error(`${label} 未找到 ${marker}，无法打包`)
  }
  return code.slice(0, idx) + `__cockpitCapture(${JSON.stringify(kind)}, ` + code.slice(idx + marker.length)
}

const uiKitBuilt = await esbuild.build({
  entryPoints: [UI_KIT_SRC],
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: '__cockpitUiKit',
  platform: 'browser',
  target: ['es2020'],
  write: false,
  legalComments: 'none',
})
const uiKitCode = uiKitBuilt.outputFiles[0].text
const uiKitBytes = Buffer.byteLength(uiKitCode, 'utf8')

const boardCode = rewriteLoaderCall(fs.readFileSync(BOARD_SRC, 'utf8'), 'packages/board/client.js', 'board')
const memoryCode = rewriteLoaderCall(fs.readFileSync(MEMORY_SRC, 'utf8'), 'packages/memory/lib/client.js', 'memory')
const obsidianCode = rewriteLoaderCall(fs.readFileSync(OBSIDIAN_SRC, 'utf8'), 'packages/obsidian/lib/client.js', 'obsidian')

const rawOutput = `window.__ModuleLoader__.load({
  id: ${JSON.stringify(PLUGIN_ID)},
  factory: function (require) {
    'use strict'
    ${uiKitCode}
    if (typeof window !== 'undefined' && typeof __cockpitUiKit !== 'undefined') {
      window.__dshCockpitUiKit = __cockpitUiKit
    }
    var __captured = []
    function __cockpitCapture(kind, def) {
      if (def && typeof def.factory === 'function') {
        __captured.push({ kind: kind, id: def.id, factory: def.factory })
      }
    }

    ;(function () {
${boardCode}
    })()

    ;(function () {
${memoryCode}
    })()

    ;(function () {
${obsidianCode}
    })()

    var __mods = __captured.map(function (def) {
      try {
        return { kind: def.kind, id: def.id, mod: def.factory(require) || {} }
      } catch (err) {
        if (typeof console !== 'undefined' && console.error) {
          console.error('[dsh-agent-cockpit] 子客户端初始化失败:', def.id, err)
        }
        return { kind: def.kind, id: def.id, mod: {} }
      }
    })

    var __inject = []
    var __en = {}
    var __zh = {}
    __mods.forEach(function (entry) {
      var m = entry.mod
      if (Array.isArray(m.inject)) {
        m.inject.forEach(function (dep) {
          if (__inject.indexOf(dep) < 0) __inject.push(dep)
        })
      }
      if (m.en && typeof m.en === 'object') Object.assign(__en, m.en)
      if (m.zh && typeof m.zh === 'object') Object.assign(__zh, m.zh)
    })

    function __createScopedClientCtx(parentCtx) {
      var disposers = []
      var disposed = false
      var scoped = Object.create(parentCtx || null)
      scoped.effect = function (fn, label) {
        if (disposed) return function () {}
        var d
        try {
          d = parentCtx && typeof parentCtx.effect === 'function' ? parentCtx.effect(fn, label) : fn()
        } catch (err) {
          if (typeof console !== 'undefined' && console.error) {
            console.error('[dsh-agent-cockpit] 子客户端 effect 注册失败:', label, err)
          }
          return function () {}
        }
        if (typeof d === 'function') disposers.push(d)
        return function () {
          var idx = disposers.indexOf(d)
          if (idx >= 0) disposers.splice(idx, 1)
          if (typeof d === 'function') {
            try { d() } catch (e) { /* ignore */ }
          }
        }
      }
      return {
        ctx: scoped,
        dispose: function () {
          if (disposed) return
          disposed = true
          while (disposers.length > 0) {
            var d = disposers.pop()
            try { d() } catch (e) { /* ignore */ }
          }
        }
      }
    }

    return {
      inject: __inject,
      en: __en,
      zh: __zh,
      apply: function (ctx) {
        var args = Array.prototype.slice.call(arguments)
        var memoryEntries = []
        var obsidianEntries = []
        __mods.forEach(function (entry) {
          var m = entry.mod
          if (typeof m.apply !== 'function') return
          if (entry.kind === 'memory') {
            memoryEntries.push(entry)
            return
          }
          if (entry.kind === 'obsidian') {
            obsidianEntries.push(entry)
            return
          }
          try {
            m.apply.apply(m, args)
          } catch (err) {
            if (typeof console !== 'undefined' && console.error) {
              console.error('[dsh-agent-cockpit] 子客户端 apply 失败:', entry.id, err)
            }
          }
        })

        if (memoryEntries.length === 0 && obsidianEntries.length === 0) return

        var memoryScope = null
        var obsidianScope = null
        var tornDown = false

        function mountScopedEntries(entries, currentScope, label) {
          if (tornDown || currentScope || entries.length === 0) return currentScope
          var scope = __createScopedClientCtx(ctx)
          var subArgs = [scope.ctx].concat(args.slice(1))
          entries.forEach(function (entry) {
            try {
              entry.mod.apply.apply(entry.mod, subArgs)
            } catch (err) {
              if (typeof console !== 'undefined' && console.error) {
                console.error('[dsh-agent-cockpit] ' + label + ' apply 失败:', entry.id, err)
              }
            }
          })
          return scope
        }

        function mountMemoryClient() {
          memoryScope = mountScopedEntries(memoryEntries, memoryScope, '内置记忆子客户端')
        }

        function unmountMemoryClient() {
          if (!memoryScope) return
          var s = memoryScope
          memoryScope = null
          s.dispose()
        }

        function mountObsidianClient() {
          obsidianScope = mountScopedEntries(obsidianEntries, obsidianScope, '内置 Obsidian 子客户端')
        }

        function unmountObsidianClient() {
          if (!obsidianScope) return
          var s = obsidianScope
          obsidianScope = null
          s.dispose()
        }

        function onCockpitSettingsChange(ev) {
          var detail = ev && ev.detail
          if (!detail) return
          if (typeof detail.memoryEnabled === 'boolean') {
            if (detail.memoryEnabled) mountMemoryClient()
            else unmountMemoryClient()
          }
          if (typeof detail.obsidianEnabled === 'boolean') {
            if (detail.obsidianEnabled) mountObsidianClient()
            else unmountObsidianClient()
          }
        }

        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('dsh-agent-cockpit:settings-change', onCockpitSettingsChange)
        }

        if (ctx && typeof ctx.effect === 'function') {
          ctx.effect(function () {
            return function () {
              tornDown = true
              unmountMemoryClient()
              unmountObsidianClient()
              if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('dsh-agent-cockpit:settings-change', onCockpitSettingsChange)
              }
            }
          }, 'dsh-agent-cockpit: optional client lifecycle')
        }

        if (typeof fetch === 'function') {
          fetch('/dsh-agent-cockpit/api/v1/config', { cache: 'no-store' })
            .then(function (r) { return r && r.ok ? r.json().catch(function () { return null }) : null })
            .then(function (data) {
              if (tornDown) return
              if (data && data.memoryEnabled === false) unmountMemoryClient()
              else mountMemoryClient()
              if (data && data.obsidianEnabled === false) unmountObsidianClient()
              else mountObsidianClient()
            })
            .catch(function () {
              if (!tornDown) {
                mountMemoryClient()
                mountObsidianClient()
              }
            })
        } else {
          mountMemoryClient()
          mountObsidianClient()
        }
      }
    }
  }
})
`

const banner = `/* AUTO-GENERATED by scripts/build-client.mjs — DO NOT EDIT DIRECTLY.
 * Source: lib/ui-kit.mjs + packages/board/client.js + packages/memory/lib/client.js + packages/obsidian/lib/client.js
 * Wire format: DSH ModuleLoader (id === ${JSON.stringify(PLUGIN_ID)})
 */
`
const rawBytes = Buffer.byteLength(rawOutput, 'utf8')
fs.writeFileSync(OUT_FILE, banner + rawOutput, { encoding: 'utf8' })
if (!NO_MINIFY) {
  await esbuild.build({
    entryPoints: [OUT_FILE],
    outfile: OUT_FILE,
    allowOverwrite: true,
    bundle: false,
    minify: true,
    target: ['es2020'],
    legalComments: 'none',
    banner: { js: banner.trimEnd() },
  })
}
const finalBytes = fs.statSync(OUT_FILE).size
console.log(
  `Built ${path.relative(ROOT, OUT_FILE)} (${finalBytes} bytes, raw=${rawBytes} bytes, ui-kit=${uiKitBytes} bytes, id=${PLUGIN_ID})`,
)
