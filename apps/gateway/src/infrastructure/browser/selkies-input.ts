import {
  BROWSER_CURSOR_MAX_BASE64_CHARS, BROWSER_CURSOR_MAX_SIZE, BROWSER_INPUT_MAX_DELETE_BEFORE, BROWSER_INPUT_TEXT_MAX_BYTES,
  isBrowserCursorImage,
  type BrowserControlAction, type BrowserCursorImage,
} from '@keiko/protocol/gateway'

/** Selkies Wayland 鼠标按键掩码（与 DOM `event.buttons` 的右/中位顺序不同）。 */
const SELKIES_BTN_LEFT = 1
const SELKIES_BTN_MIDDLE = 2
const SELKIES_BTN_RIGHT = 4

/** X11 keysym 常量（Selkies 2.3.0 `kd`/`ku` 协议与 Wayland 键位查找表一致）。 */
export const XK_CONTROL_L = 0xffe3
export const XK_CONTROL_R = 0xffe4
export const XK_ALT_L = 0xffe9
export const XK_ALT_R = 0xffea
export const XK_SUPER_L = 0xffeb
export const XK_SUPER_R = 0xffec
export const XK_SHIFT_L = 0xffe1
export const XK_SHIFT_R = 0xffe2

const XK_BACKSPACE = 0xff08

const NAMED_KEYSYMS: Readonly<Record<string, number>> = {
  Backspace: XK_BACKSPACE,
  Tab: 0xff09,
  Enter: 0xff0d,
  Pause: 0xff13,
  ScrollLock: 0xff14,
  Escape: 0xff1b,
  Delete: 0xffff,
  Home: 0xff50,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  PageUp: 0xff55,
  PageDown: 0xff56,
  End: 0xff57,
  Insert: 0xff63,
  ContextMenu: 0xff67,
  NumLock: 0xff7f,
  CapsLock: 0xffe5,
  Shift: XK_SHIFT_L,
  Control: XK_CONTROL_L,
  Alt: XK_ALT_L,
  AltGraph: 0xfe03,
  Meta: XK_SUPER_L,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
}

const CODE_KEYSYMS: Readonly<Record<string, number>> = {
  ShiftLeft: XK_SHIFT_L,
  ShiftRight: XK_SHIFT_R,
  ControlLeft: XK_CONTROL_L,
  ControlRight: XK_CONTROL_R,
  AltLeft: XK_ALT_L,
  AltRight: XK_ALT_R,
  MetaLeft: XK_SUPER_L,
  MetaRight: XK_SUPER_R,
  NumpadEnter: 0xff8d,
  NumpadAdd: 0xffab,
  NumpadSubtract: 0xffad,
  NumpadMultiply: 0xffaa,
  NumpadDivide: 0xffaf,
  NumpadDecimal: 0xffae,
  Minus: 0x2d,
  Equal: 0x3d,
  BracketLeft: 0x5b,
  BracketRight: 0x5d,
  Backslash: 0x5c,
  Semicolon: 0x3b,
  Quote: 0x27,
  Backquote: 0x60,
  Comma: 0x2c,
  Period: 0x2e,
  Slash: 0x2f,
  Space: 0x20,
}

const MODIFIER_BITS: readonly (readonly [bit: number, keysym: number])[] = [
  [1, XK_ALT_L],
  [2, XK_CONTROL_L],
  [4, XK_SUPER_L],
  [8, XK_SHIFT_L],
]

/** 左右修饰键共用协议掩码，临时松键时仍须保留原始 keysym。 */
function modifierBit(keysym: number): number {
  if (keysym === XK_ALT_L || keysym === XK_ALT_R) return 1
  if (keysym === XK_CONTROL_L || keysym === XK_CONTROL_R) return 2
  if (keysym === XK_SUPER_L || keysym === XK_SUPER_R) return 4
  if (keysym === XK_SHIFT_L || keysym === XK_SHIFT_R) return 8
  return 0
}

/** 将 DOM `PointerEvent.buttons`（1=左、2=右、4=中）转换为 Selkies `m` 掩码（1=左、2=中、4=右）。 */
export function domButtonsToSelkiesMask(buttons: number): number {
  let mask = 0
  if (buttons & 1) mask |= SELKIES_BTN_LEFT
  if (buttons & 4) mask |= SELKIES_BTN_MIDDLE
  if (buttons & 2) mask |= SELKIES_BTN_RIGHT
  return mask
}

/**
 * 将单个 Unicode 字符转为 X11 keysym：
 * - ASCII / Latin-1 可打印字符（0x20..0xff）直接对应其码点；
 * - 其余 Unicode 码点编码为 `0x0100_0000 | codePoint`。
 */
function charToKeysym(ch: string): number | null {
  const cp = ch.codePointAt(0)
  if (cp === undefined || cp < 0x20) return null
  if (cp <= 0xff) return cp
  return (0x0100_0000 | cp) >>> 0
}

/** 将控制协议中的 `key` / `code` 解析为 Selkies `kd`/`ku` 使用的 X11 keysym。 */
export function resolveSelkiesKeysym(action: Pick<Extract<BrowserControlAction, { kind: 'key' }>, 'key' | 'code'>): number | null {
  const byCode = CODE_KEYSYMS[action.code]
  if (byCode !== undefined && (action.key === 'Shift' || action.key === 'Control' || action.key === 'Alt' || action.key === 'Meta' || action.code.startsWith('Numpad'))) {
    return byCode
  }
  const named = NAMED_KEYSYMS[action.key]
  if (named !== undefined) return named
  if (/^Numpad[0-9]$/.test(action.code)) {
    return 0xffb0 + Number(action.code[6])
  }
  // 单字符按键优先按 `action.key` 解析（保留大小写和标点），组合键修饰导致 Dead/非 ASCII 时回退 `code`。
  const chars = Array.from(action.key)
  if (chars.length === 1) {
    const ks = charToKeysym(chars[0]!)
    if (ks !== null) return ks
  }
  if (/^Key[A-Z]$/.test(action.code)) {
    return action.code.charCodeAt(3) + 32
  }
  if (/^Digit[0-9]$/.test(action.code)) {
    return action.code.charCodeAt(5)
  }
  const fkey = /^F([1-9]|1[0-2])$/.exec(action.code)
  if (fkey) return 0xffbe + (Number(fkey[1]) - 1)
  return byCode ?? null
}

/** 校验并规范化纯文本内容：剔除非法控制字符并按 UTF-8 字节上限安全截断（不破坏代理对）。 */
export function sanitizeClipboardText(raw: string, maxBytes = BROWSER_INPUT_TEXT_MAX_BYTES): string {
  const cleaned = raw.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '')
  if (!cleaned) return ''
  if (Buffer.byteLength(cleaned) <= maxBytes) return cleaned
  let bytes = 0
  let result = ''
  for (const ch of cleaned) {
    const size = Buffer.byteLength(ch)
    if (bytes + size > maxBytes) break
    result += ch
    bytes += size
  }
  return result
}

/**
 * 解析 Selkies `cursor,{...}` 文本帧为受控 `BrowserCursorImage`。
 * 畸形或超限尺寸的光标消息返回 null 并由上层静默忽略。
 */
export function parseSelkiesCursorMessage(text: string): BrowserCursorImage | null {
  if (!text.startsWith('cursor,')) return null
  const jsonText = text.slice('cursor,'.length)
  if (jsonText.length > BROWSER_CURSOR_MAX_BASE64_CHARS + 512) return null
  let parsed: unknown
  try { parsed = JSON.parse(jsonText) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const raw = parsed as Record<string, unknown>
  const candidate: BrowserCursorImage = {
    pngBase64: typeof raw.curdata === 'string' ? raw.curdata : '',
    width: typeof raw.width === 'number' ? raw.width : -1,
    height: typeof raw.height === 'number' ? raw.height : -1,
    hotX: typeof raw.hotx === 'number' ? raw.hotx : -1,
    hotY: typeof raw.hoty === 'number' ? raw.hoty : -1,
    handle: typeof raw.handle === 'number' ? raw.handle : -1,
  }
  if (candidate.width > BROWSER_CURSOR_MAX_SIZE || candidate.height > BROWSER_CURSOR_MAX_SIZE) return null
  return isBrowserCursorImage(candidate) ? candidate : null
}

const SELKIES_CLIPBOARD_FLAVORS_MIME = 'application/x-selkies-clipboard-flavours'
const MAX_CLIPBOARD_FLAVORS_BYTES = 256 * 1024

/** 从 Selkies multi-flavor JSON 信封中提取纯文本字段；不含纯文本或解析失败返回 null。 */
function extractPlainTextFromFlavors(rawUtf8: string): string | null {
  let parsed: unknown
  try { parsed = JSON.parse(rawUtf8) } catch { return null }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  for (const key of ['text/plain;charset=utf-8', 'text/plain;charset=UTF-8', 'text/plain']) {
    const value = record[key]
    if (typeof value === 'string') {
      const sanitized = sanitizeClipboardText(value)
      return sanitized || null
    }
  }
  return null
}

/**
 * 解析 Selkies 单帧纯文本剪贴板消息（`clipboard,<base64>` 或 `clipboard_binary,application/x-selkies-clipboard-flavours,<base64>`）。
 * 图片等其他二进制 MIME 一律忽略；超过上限的纯文本安全截断，解码失败或清洗后为空返回 null。
 */
export function parseSelkiesClipboardMessage(text: string): string | null {
  if (text.startsWith('clipboard,')) {
    const encoded = text.slice('clipboard,'.length).trim()
    if (!encoded || encoded.length > BROWSER_INPUT_TEXT_MAX_BYTES * 2 + 64) return null
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8')
      const sanitized = sanitizeClipboardText(decoded)
      return sanitized || null
    } catch {
      return null
    }
  }
  if (text.startsWith('clipboard_binary,')) {
    const rest = text.slice('clipboard_binary,'.length)
    const comma = rest.indexOf(',')
    if (comma <= 0) return null
    const mime = rest.slice(0, comma).trim()
    if (mime !== SELKIES_CLIPBOARD_FLAVORS_MIME) return null
    const encoded = rest.slice(comma + 1).trim()
    if (!encoded || encoded.length > Math.ceil(MAX_CLIPBOARD_FLAVORS_BYTES * 4 / 3) + 64) return null
    try {
      return extractPlainTextFromFlavors(Buffer.from(encoded, 'base64').toString('utf8'))
    } catch {
      return null
    }
  }
  return null
}

/**
 * 每条 Selkies 控制连接独立的剪贴板帧重组器：
 * - 支持单帧纯文本、多 flavor 信封以及分片传输（`clipboard_start`/`clipboard_data`/`clipboard_finish`）；
 * - 遇到 `clipboard_secret` 时抑制紧随其后的下一次剪贴板载荷；
 * - 图片及其他非文本 MIME 直接丢弃。
 */
export class SelkiesClipboardAssembler {
  private nextSecret = false
  private multipart?: {
    readonly mode: 'plain' | 'flavors'
    readonly maxBytes: number
    readonly chunks: Buffer[]
    collectedBytes: number
    readonly secret: boolean
    overflowed: boolean
  }

  /** 重置未完成的分片状态与敏感标记。 */
  reset(): void {
    this.nextSecret = false
    this.multipart = undefined
  }

  /** 喂入一条 Selkies 文本消息；若产出可下发的纯文本剪贴板内容则返回字符串，否则返回 null。 */
  feed(message: string): string | null {
    if (message === 'clipboard_secret') {
      this.nextSecret = true
      return null
    }
    if (message.startsWith('clipboard,') || message.startsWith('clipboard_binary,')) {
      const secret = this.nextSecret
      this.nextSecret = false
      this.multipart = undefined
      if (secret) return null
      return parseSelkiesClipboardMessage(message)
    }
    if (message.startsWith('clipboard_start,')) {
      const secret = this.nextSecret
      this.nextSecret = false
      this.multipart = undefined
      const parts = message.split(',')
      const mime = parts[1]?.trim() ?? ''
      if (mime === 'text/plain' || mime.startsWith('text/plain;')) {
        this.multipart = {
          mode: 'plain',
          maxBytes: BROWSER_INPUT_TEXT_MAX_BYTES + 16,
          chunks: [],
          collectedBytes: 0,
          secret,
          overflowed: false,
        }
      } else if (mime === SELKIES_CLIPBOARD_FLAVORS_MIME) {
        this.multipart = {
          mode: 'flavors',
          maxBytes: MAX_CLIPBOARD_FLAVORS_BYTES,
          chunks: [],
          collectedBytes: 0,
          secret,
          overflowed: false,
        }
      }
      return null
    }
    if (message.startsWith('clipboard_data,')) {
      const transfer = this.multipart
      if (!transfer || transfer.secret) return null
      const encoded = message.slice('clipboard_data,'.length).trim()
      if (!encoded) return null
      try {
        const chunk = Buffer.from(encoded, 'base64')
        if (transfer.collectedBytes < transfer.maxBytes) {
          const remaining = transfer.maxBytes - transfer.collectedBytes
          if (chunk.length > remaining) {
            transfer.chunks.push(chunk.subarray(0, remaining))
            transfer.collectedBytes += remaining
            transfer.overflowed = true
          } else {
            transfer.chunks.push(chunk)
            transfer.collectedBytes += chunk.length
          }
        } else {
          transfer.overflowed = true
        }
      } catch {
        this.multipart = undefined
      }
      return null
    }
    if (message === 'clipboard_finish') {
      const transfer = this.multipart
      this.multipart = undefined
      if (!transfer || transfer.secret || transfer.chunks.length === 0) return null
      const raw = Buffer.concat(transfer.chunks).toString('utf8')
      if (transfer.mode === 'plain') {
        const sanitized = sanitizeClipboardText(raw)
        return sanitized || null
      }
      if (transfer.overflowed) return null
      return extractPlainTextFromFlavors(raw)
    }
    return null
  }
}

/**
 * 单代托管浏览器的 Selkies 原生 Wayland 输入状态机：
 * - 跟踪指针序号、按键掩码与已按下的 X11 keysym，并在失去控制权或失焦时一键 `kr` 复位；
 * - 将 Keiko 控制动作翻译为 Selkies 2.3.0 wire verbs（`m`、`sf`/`sfe`、`kd`/`ku`、`co,end`、`cw`、`REQUEST_CLIPBOARD`）。
 */
export class SelkiesInputTranslator {
  private pointerSeq = 0
  private lastX = 0
  private lastY = 0
  private lastButtonsMask = 0
  private readonly heldKeysyms = new Set<number>()
  private readonly codeToHeldKeysym = new Map<string, number>()
  private modifierBits = 0
  private fingerScrollActive = false

  /** 当前已按下、需定期发送 `kh` 心跳保活的 X11 keysym 列表。 */
  get activeKeysyms(): readonly number[] {
    return [...this.heldKeysyms]
  }

  /** 是否处于触控板/滚轮滑动未收尾状态，用于超时后自动补发 `sfe`。 */
  get isFingerScrolling(): boolean {
    return this.fingerScrollActive
  }

  /** 构造 `kh,<keysym>,...` 保活心跳；无按下键时返回 null。 */
  buildHeartbeat(): string | null {
    if (this.heldKeysyms.size === 0) return null
    return `kh,${[...this.heldKeysyms].join(',')}`
  }

  /** 结束连续滚动手势，避免 GTK/Chromium 误加惯性回弹。 */
  endFingerScroll(): string | null {
    if (!this.fingerScrollActive) return null
    this.fingerScrollActive = false
    return 'sfe'
  }

  /** 重置全部已按下鼠标按键与键盘状态（切租约、断线或失焦时调用）。 */
  reset(): string[] {
    const commands: string[] = []
    if (this.fingerScrollActive) {
      this.fingerScrollActive = false
      commands.push('sfe')
    }
    if (this.lastButtonsMask !== 0) {
      this.lastButtonsMask = 0
      this.pointerSeq += 1
      commands.push(`m,${this.lastX},${this.lastY},0,0,${this.pointerSeq}`)
    }
    if (this.heldKeysyms.size > 0 || this.codeToHeldKeysym.size > 0 || this.modifierBits !== 0) {
      this.heldKeysyms.clear()
      this.codeToHeldKeysym.clear()
      this.modifierBits = 0
      commands.push('kr')
    }
    return commands
  }

  /**
   * 将单条已校验的 Keiko `BrowserControlAction` 翻译为一条或多条 Selkies 2.3.0 文本协议指令。
   * `resize` 由 `SelkiesStreamBridge.resize` 专用通道处理，不经过此方法。
   */
  translate(action: Exclude<BrowserControlAction, { kind: 'resize' }>): string[] {
    switch (action.kind) {
      case 'pointer': {
        const commands: string[] = []
        if (this.fingerScrollActive) {
          this.fingerScrollActive = false
          commands.push('sfe')
        }
        if (action.phase === 'down') {
          commands.push(...this.syncModifiers(action.modifiers))
        }
        const x = Math.max(0, Math.round(action.x))
        const y = Math.max(0, Math.round(action.y))
        const mask = domButtonsToSelkiesMask(action.buttons)
        this.lastX = x
        this.lastY = y
        this.lastButtonsMask = mask
        this.pointerSeq += 1
        commands.push(`m,${x},${y},${mask},0,${this.pointerSeq}`)
        return commands
      }
      case 'wheel': {
        const commands: string[] = []
        const x = Math.max(0, Math.round(action.x))
        const y = Math.max(0, Math.round(action.y))
        if (x !== this.lastX || y !== this.lastY) {
          this.lastX = x
          this.lastY = y
          this.pointerSeq += 1
          commands.push(`m,${x},${y},${this.lastButtonsMask},0,${this.pointerSeq}`)
        }
        commands.push(...this.syncModifiers(action.modifiers))
        const dx = Math.max(-4096, Math.min(4096, action.deltaX))
        const dy = Math.max(-4096, Math.min(4096, action.deltaY))
        if (dx !== 0 || dy !== 0) {
          this.fingerScrollActive = true
          commands.push(`sf,${dx.toFixed(2)},${dy.toFixed(2)}`)
        }
        return commands
      }
      case 'key': {
        const resolved = resolveSelkiesKeysym(action)
        const keysym = action.phase === 'up' && action.code
          ? (this.codeToHeldKeysym.get(action.code) ?? resolved)
          : resolved
        if (keysym === null) return []
        const commands: string[] = []
        const isModifierKey = modifierBit(keysym) !== 0

        if (action.phase === 'down') {
          if (!isModifierKey) {
            commands.push(...this.syncModifiers(action.modifiers))
          } else {
            this.recordModifierState(keysym, true)
          }
          if (action.code) {
            const previous = this.codeToHeldKeysym.get(action.code)
            if (previous !== undefined && previous !== keysym) {
              this.heldKeysyms.delete(previous)
              commands.push(`ku,${previous}`)
            }
            this.codeToHeldKeysym.set(action.code, keysym)
          }
          // 重复按下直接交由 Selkies 服务端 auto-repeat，若客户端重发 repeat=true 则不重复触发 kd。
          if (!action.repeat || !this.heldKeysyms.has(keysym)) {
            this.heldKeysyms.add(keysym)
            commands.push(`kd,${keysym}`)
          }
        } else {
          if (isModifierKey) {
            this.recordModifierState(keysym, false)
          }
          if (action.code) this.codeToHeldKeysym.delete(action.code)
          this.heldKeysyms.delete(keysym)
          commands.push(`ku,${keysym}`)
          if (isModifierKey) {
            // 松开修饰键后按客户端剩余掩码校正，避免 Mac Cmd→Ctrl 映射残留未释放的 Ctrl。
            commands.push(...this.syncModifiers(action.modifiers))
          }
        }
        return commands
      }
      case 'text': {
        const sanitized = sanitizeClipboardText(action.text)
        const count = action.deleteBefore ?? 0
        if (!count) return sanitized ? [`co,end,${sanitized}`] : []
        if (!Number.isInteger(count) || count < 1 || count > BROWSER_INPUT_MAX_DELETE_BEFORE || sanitized !== action.text) return []

        // 组字替换只占一个队列项。临时释放两侧修饰键，避免 Ctrl+Backspace 整词删除，点按不进入长按心跳。
        const modifiers = this.activeKeysyms.filter(keysym => modifierBit(keysym) !== 0)
        const commands = modifiers.map(keysym => `ku,${keysym}`)
        for (let i = 0; i < count; i++) commands.push(`kd,${XK_BACKSPACE}`, `ku,${XK_BACKSPACE}`)
        if (sanitized) commands.push(`co,end,${sanitized}`)
        for (const keysym of modifiers) commands.push(`kd,${keysym}`)
        return commands
      }
      case 'clipboard-write': {
        const sanitized = sanitizeClipboardText(action.text)
        if (!sanitized) return []
        const encoded = Buffer.from(sanitized, 'utf8').toString('base64')
        return [`cw,${encoded}`]
      }
      case 'copy': {
        // 向远端 Linux Chrome 注入 Ctrl+C 并触发 Selkies `REQUEST_CLIPBOARD` 回读剪贴板，
        // 即使页面仅更新内部选区或剪贴板延迟落盘，Selkies 内置 150ms settle 也能可靠回传。
        const commands: string[] = []
        if (this.heldKeysyms.has(XK_SUPER_L)) {
          this.heldKeysyms.delete(XK_SUPER_L)
          commands.push(`ku,${XK_SUPER_L}`)
        }
        if (this.heldKeysyms.has(XK_SUPER_R)) {
          this.heldKeysyms.delete(XK_SUPER_R)
          commands.push(`ku,${XK_SUPER_R}`)
        }
        const hadCtrl = this.heldKeysyms.has(XK_CONTROL_L) || this.heldKeysyms.has(XK_CONTROL_R)
        if (!hadCtrl) commands.push(`kd,${XK_CONTROL_L}`)
        commands.push('kd,99', 'ku,99')
        if (!hadCtrl) commands.push(`ku,${XK_CONTROL_L}`)
        commands.push('REQUEST_CLIPBOARD')
        return commands
      }
    }
  }

  private recordModifierState(keysym: number, down: boolean): void {
    const bit = modifierBit(keysym)
    if (!bit) return
    if (down) this.modifierBits |= bit
    else this.modifierBits &= ~bit
  }

  /** 按前端上报的修饰符掩码校正远端修饰键（兼容 Mac Cmd→Ctrl 改写与失焦丢键）。 */
  private syncModifiers(targetBits: number): string[] {
    const commands: string[] = []
    for (const [bit, keysym] of MODIFIER_BITS) {
      const want = (targetBits & bit) !== 0
      const has = (this.modifierBits & bit) !== 0
      if (want && !has) {
        this.modifierBits |= bit
        this.heldKeysyms.add(keysym)
        commands.push(`kd,${keysym}`)
      } else if (!want && has) {
        this.modifierBits &= ~bit
        this.heldKeysyms.delete(keysym)
        commands.push(`ku,${keysym}`)
      }
    }
    return commands
  }
}
