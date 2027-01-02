/**
 * DSH Agent Cockpit 统一 UI / 动效 / 定位工具包（编译期由 esbuild 打包进 client.js，运行时零依赖）。
 *
 * 能力：
 * 1. Lucide 矢量细线图标（Tree-shaking 按需打包，统一替换散落 Emoji 与手写 SVG）；
 * 2. Motion 弹簧物理动效（WAAPI 合成线程真实 Spring 阻尼进出场与微交互）；
 * 3. Floating UI 智能浮层定位（自动 flip / shift 防裁切，适配 4K 与多屏边缘）。
 */
import {
  Activity,
  Anchor,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Compass,
  CornerDownRight,
  Cpu,
  Eye,
  EyeOff,
  Folder,
  Maximize2,
  MessageSquare,
  Mic,
  MicOff,
  Minimize2,
  Orbit,
  Pin,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  WandSparkles,
  X,
  Zap,
} from 'lucide'
import { animate, spring } from 'motion'
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom'

const ICON_MAP = {
  activity: Activity,
  anchor: Anchor,
  'arrow-up-right': ArrowUpRight,
  bot: Bot,
  check: Check,
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  compass: Compass,
  'corner-down-right': CornerDownRight,
  cpu: Cpu,
  eye: Eye,
  'eye-off': EyeOff,
  folder: Folder,
  'maximize-2': Maximize2,
  message: MessageSquare,
  mic: Mic,
  'mic-off': MicOff,
  'minimize-2': Minimize2,
  orbit: Orbit,
  pin: Pin,
  play: Play,
  plus: Plus,
  radio: Radio,
  refresh: RefreshCw,
  send: Send,
  settings: Settings,
  sliders: SlidersHorizontal,
  sparkles: Sparkles,
  square: Square,
  trash: Trash2,
  'volume-2': Volume2,
  'volume-x': VolumeX,
  wand: WandSparkles,
  x: X,
  zap: Zap,
}

function prefersReducedMotion() {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * 以零 forwardRef 开销渲染标准 Lucide 矢量图标（兼容 React 18 与单测 fakeReact）。
 */
export function icon(React, name, opts = {}) {
  const nodes = ICON_MAP[name]
  if (!React || typeof React.createElement !== 'function' || !Array.isArray(nodes)) {
    return null
  }
  const size = opts.size != null ? opts.size : 14
  const strokeWidth = opts.strokeWidth != null ? opts.strokeWidth : 1.85
  const style = Object.assign(
    { display: 'inline-block', verticalAlign: 'middle', flexShrink: 0 },
    opts.style || null,
  )
  const svgProps = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: opts.color || 'currentColor',
    strokeWidth,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    className: opts.className || undefined,
    style,
  }
  const children = nodes.map((entry, idx) => {
    const tag = entry[0]
    const attrs = Object.assign({ key: idx }, entry[1])
    return React.createElement(tag, attrs)
  })
  return React.createElement('svg', svgProps, children)
}

export function hasIcon(name) {
  return Boolean(ICON_MAP[name])
}

/**
 * 使用 Motion 真实弹簧物理执行弹层/卡片进场动画（支持降级与无障碍减弱动效）。
 */
export function springPop(el, opts = {}) {
  if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) return null
  const dy = Number.isFinite(opts.y) ? opts.y : 8
  const fromScale = Number.isFinite(opts.scale) ? opts.scale : 0.94
  const stiffness = Number.isFinite(opts.stiffness) ? opts.stiffness : 460
  const damping = Number.isFinite(opts.damping) ? opts.damping : 30
  const mass = Number.isFinite(opts.mass) ? opts.mass : 0.72
  try {
    return animate(
      el,
      {
        opacity: [0, 1],
        transform: [
          `translate3d(0px, ${dy}px, 0px) scale(${fromScale})`,
          'translate3d(0px, 0px, 0px) scale(1)',
        ],
      },
      {
        type: spring,
        stiffness,
        damping,
        mass,
      },
    )
  } catch {
    return null
  }
}

/**
 * 轻触反馈脉冲（用于按钮激活、切换角色、语音触发反馈）。
 */
export function springPulse(el, opts = {}) {
  if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) return null
  const peak = Number.isFinite(opts.scale) ? opts.scale : 1.07
  try {
    return animate(
      el,
      {
        transform: ['scale(1)', `scale(${peak})`, 'scale(1)'],
      },
      {
        type: spring,
        stiffness: 520,
        damping: 22,
        mass: 0.65,
      },
    )
  } catch {
    return null
  }
}

/**
 * 使用 Floating UI 将浮层锚定到参考元素（自动 flip 翻转 + shift 防裁切 + autoUpdate 实时跟随）。
 */
export function bindFloating(referenceEl, floatingEl, opts = {}) {
  if (!referenceEl || !floatingEl) return () => {}
  const placement = opts.placement || 'top'
  const gap = Number.isFinite(opts.offset) ? opts.offset : 8
  const padding = Number.isFinite(opts.padding) ? opts.padding : 12
  const strategy = opts.strategy || 'fixed'
  const animateOnce = opts.animate !== false
  let animated = false
  let stopped = false

  const update = () => {
    if (stopped) return
    computePosition(referenceEl, floatingEl, {
      placement,
      strategy,
      middleware: [
        offset(gap),
        flip({ padding, fallbackAxisSideDirection: 'start' }),
        shift({ padding }),
      ],
    })
      .then(({ x, y, placement: resolvedPlacement }) => {
        if (stopped) return
        floatingEl.style.position = strategy
        floatingEl.style.left = `${Math.round(x)}px`
        floatingEl.style.top = `${Math.round(y)}px`
        floatingEl.style.right = 'auto'
        floatingEl.style.bottom = 'auto'
        floatingEl.dataset.floatingPlacement = resolvedPlacement
        if (animateOnce && !animated && !floatingEl.dataset.floatingPopped) {
          animated = true
          floatingEl.dataset.floatingPopped = '1'
          const fromY = String(resolvedPlacement).startsWith('top') ? 7 : -7
          springPop(floatingEl, { y: fromY, scale: 0.95 })
        }
      })
      .catch(() => {})
  }

  let stopAuto = null
  try {
    stopAuto = autoUpdate(referenceEl, floatingEl, update, {
      ancestorScroll: true,
      ancestorResize: true,
      elementResize: true,
    })
  } catch {
    update()
  }

  return () => {
    stopped = true
    if (typeof stopAuto === 'function') {
      try { stopAuto() } catch {}
    }
  }
}

/**
 * 使用 Floating UI 虚拟坐标锚点将右键菜单精准贴在指针位置并自动防边缘溢出。
 */
export function positionAtPoint(x, y, floatingEl, opts = {}) {
  if (!floatingEl || !Number.isFinite(x) || !Number.isFinite(y)) return Promise.resolve(null)
  const virtualRef = {
    getBoundingClientRect() {
      return {
        width: 0,
        height: 0,
        x,
        y,
        top: y,
        left: x,
        right: x,
        bottom: y,
      }
    },
  }
  const placement = opts.placement || 'bottom-start'
  const padding = Number.isFinite(opts.padding) ? opts.padding : 10
  const gap = Number.isFinite(opts.offset) ? opts.offset : 4
  const animatePop = opts.animate !== false

  return computePosition(virtualRef, floatingEl, {
    placement,
    strategy: 'fixed',
    middleware: [
      offset(gap),
      flip({ padding, fallbackAxisSideDirection: 'end' }),
      shift({ padding }),
    ],
  })
    .then(({ x: fx, y: fy, placement: resolvedPlacement }) => {
      floatingEl.style.position = 'fixed'
      floatingEl.style.left = `${Math.round(fx)}px`
      floatingEl.style.top = `${Math.round(fy)}px`
      floatingEl.style.right = 'auto'
      floatingEl.style.bottom = 'auto'
      floatingEl.dataset.floatingPlacement = resolvedPlacement
      if (animatePop && !floatingEl.dataset.floatingPopped) {
        floatingEl.dataset.floatingPopped = '1'
        const fromY = String(resolvedPlacement).startsWith('top') ? 6 : -6
        springPop(floatingEl, { y: fromY, scale: 0.95, stiffness: 520, damping: 32 })
      }
      return { x: fx, y: fy, placement: resolvedPlacement }
    })
    .catch(() => null)
}

export const version = '1.0.0'
