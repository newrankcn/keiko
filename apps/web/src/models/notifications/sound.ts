/** 提示音类别：需人工介入、任务完成、任务失败或中断。 */
export type NotificationSoundKind = 'attention' | 'success' | 'error'

interface AudioContextConstructor {
  new (): AudioContext
}

let sharedAudioContext: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof globalThis === 'undefined') return null
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor
    webkitAudioContext?: AudioContextConstructor
  }
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext
  if (!Ctor) return null
  try {
    if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new Ctor()
    }
    if (sharedAudioContext.state === 'suspended') {
      void sharedAudioContext.resume().catch(() => undefined)
    }
    return sharedAudioContext
  } catch {
    return null
  }
}

const TONE_PROFILES: Readonly<Record<NotificationSoundKind, readonly { freq: number; delay: number; duration: number; type: OscillatorType }[]>> = {
  attention: [
    { freq: 659.25, delay: 0, duration: 0.11, type: 'sine' },
    { freq: 880, delay: 0.1, duration: 0.16, type: 'sine' },
  ],
  success: [
    { freq: 523.25, delay: 0, duration: 0.1, type: 'sine' },
    { freq: 783.99, delay: 0.09, duration: 0.14, type: 'sine' },
  ],
  error: [
    { freq: 392, delay: 0, duration: 0.12, type: 'triangle' },
    { freq: 311.13, delay: 0.12, duration: 0.16, type: 'triangle' },
  ],
}

/**
 * 使用 Web Audio API 合成轻量柔和提示音（无外部音频资源依赖）。
 * 浏览器自动播放受限或环境不支持 AudioContext 时静默返回 false，不抛出异常。
 */
export function playNotificationSound(kind: NotificationSoundKind): boolean {
  const ctx = getAudioContext()
  if (!ctx || ctx.state === 'closed') return false
  try {
    const now = ctx.currentTime
    const notes = TONE_PROFILES[kind]
    for (const note of notes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = note.type
      osc.frequency.setValueAtTime(note.freq, now + note.delay)

      gain.gain.setValueAtTime(0.0001, now + note.delay)
      gain.gain.exponentialRampToValueAtTime(0.09, now + note.delay + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + note.delay + note.duration)

      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + note.delay)
      osc.stop(now + note.delay + note.duration + 0.02)
    }
    return true
  } catch {
    return false
  }
}
