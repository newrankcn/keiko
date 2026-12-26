import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import { AlertTriangle, Bell, BellOff, CheckCircle2, Info, Send } from 'lucide-react'
import type { NotificationEventPreferences, NotificationPreferencesPatch, NotificationTriggerPolicy } from '@keiko/protocol/gateway'
import {
  detectNotificationCapability,
  requestWebNotificationPermission,
  sendTestNotification,
  updateClientNotificationPreferences,
  type NotificationCapability,
} from '../../models/notifications/notification-service.js'
import { notificationStore } from '../../models/notifications/notification-store.js'
import { Badge } from '../../ui/badge.js'
import { Button } from '../../ui/button.js'

const TRIGGER_POLICY_OPTIONS: ReadonlyArray<{
  value: NotificationTriggerPolicy
  label: string
  description: string
}> = [
  {
    value: 'background_or_other_session',
    label: '窗口在后台，或非当前查看会话有动态时提醒（推荐）',
    description: '正在查看当前会话时不打扰；切到后台、设置页或其他会话时发送系统通知。',
  },
  {
    value: 'background_only',
    label: '仅窗口在后台或失焦时发送系统通知',
    description: '应用在前台时仅通过侧栏标识与页内轻提示展示其他会话动态。',
  },
  {
    value: 'always',
    label: '始终发送系统通知',
    description: '所有已开启事件一律发送系统通知，由系统免打扰模式统一控制。',
  },
]

const EVENT_TOGGLES: ReadonlyArray<{
  key: keyof NotificationEventPreferences
  label: string
  description: string
}> = [
  {
    key: 'approvalRequested',
    label: '工具调用待审批',
    description: '文件写入、命令执行或 MCP 工具需要你确认放行时提醒。',
  },
  {
    key: 'questionRequested',
    label: '智能体提问等待答复',
    description: '智能体发起结构化提问并暂停等待你的回答时提醒。',
  },
  {
    key: 'runCompleted',
    label: '任务完成',
    description: '后台对话任务执行完成并提交最终结果时提醒。',
  },
  {
    key: 'runFailed',
    label: '任务执行失败',
    description: '任务因模型、工具或依赖错误失败时提醒。',
  },
  {
    key: 'runInterrupted',
    label: '任务异常中断',
    description: '任务因异常中断且需要你确认恢复时提醒。',
  },
]

function capabilityPresentation(capability: NotificationCapability): {
  badge: string
  variant: 'secondary' | 'outline' | 'destructive'
  description: string
  tone: 'ok' | 'warn' | 'info'
} {
  switch (capability) {
    case 'desktop-native':
      return {
        badge: '桌面原生通知',
        variant: 'secondary',
        description: '使用系统原生通知中心与 Dock/任务栏角标；开启托盘保活关闭主窗口后，后台任务仍会继续提醒。',
        tone: 'ok',
      }
    case 'web-granted':
      return {
        badge: '浏览器通知已开启',
        variant: 'secondary',
        description: '已获得浏览器系统通知权限，支持系统弹窗、标签页未读计数、多标签自动防重与提示音。',
        tone: 'ok',
      }
    case 'web-default':
      return {
        badge: '尚未授权',
        variant: 'outline',
        description: '授权浏览器系统通知后，切到其他窗口或后台标签页时仍能收到桌面弹窗；未授权时将使用页内提示与标签页角标。',
        tone: 'info',
      }
    case 'web-denied':
      return {
        badge: '权限已拒绝',
        variant: 'destructive',
        description: '浏览器已阻止此站点发送系统通知，请在浏览器地址栏站点设置中重新允许；当前会自动使用页内提示与标签页计数。',
        tone: 'warn',
      }
    case 'web-insecure-context':
      return {
        badge: '非 HTTPS 降级模式',
        variant: 'outline',
        description: '当前通过非 HTTPS 远程地址访问，浏览器安全策略限制系统通知；站内提示、侧栏标记、标签页计数与提示音仍可正常使用。',
        tone: 'warn',
      }
    case 'web-unsupported':
      return {
        badge: '仅站内提醒',
        variant: 'outline',
        description: '当前浏览器不支持网页系统通知（常见于移动端浏览器），将自动降级为页内提示、侧栏状态标记与提示音。',
        tone: 'info',
      }
  }
}

/** 管理当前设备的消息通知偏好；桌面端自动同步至 userData 供托盘后台复用，不随账号跨设备覆盖。 */
export function NotificationsSettingsView({ onOpenWorkbench }: { onOpenWorkbench?: () => void }) {
  const preferences = useStore(notificationStore, (state) => state.preferences)
  const [capability, setCapability] = useState<NotificationCapability>(() => detectNotificationCapability())
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const syncCapability = () => { setCapability(detectNotificationCapability()) }
    window.addEventListener('focus', syncCapability)
    document.addEventListener('visibilitychange', syncCapability)
    return () => {
      window.removeEventListener('focus', syncCapability)
      document.removeEventListener('visibilitychange', syncCapability)
    }
  }, [])

  const applyPatch = async (patch: NotificationPreferencesPatch) => {
    setSaving(true)
    setError('')
    try {
      await updateClientNotificationPreferences(patch)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存通知偏好失败。')
    } finally {
      setSaving(false)
    }
  }

  const handleRequestPermission = async () => {
    setError('')
    setFeedback('')
    const next = await requestWebNotificationPermission()
    setCapability(next)
    if (next === 'web-granted') {
      setFeedback('已开启浏览器系统通知权限。')
    } else if (next === 'web-denied') {
      setFeedback('浏览器通知权限被拒绝，可在浏览器站点设置中重新开启。')
    }
  }

  const handleTest = async () => {
    setTesting(true)
    setError('')
    setFeedback('')
    try {
      const result = await sendTestNotification(onOpenWorkbench)
      setFeedback(result)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送测试通知失败。')
    } finally {
      setTesting(false)
    }
  }

  const capInfo = capabilityPresentation(capability)
  const isDesktop = capability === 'desktop-native'

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="border-b border-border px-3 py-4 sm:px-6">
        <h1 className="text-[15px] font-semibold">消息通知</h1>
        <p className="mt-1 text-[12px] text-muted-foreground">
          {isDesktop
            ? '通知偏好保存在当前桌面客户端，窗口关闭进托盘保活后同样生效，不随账号跨设备同步。'
            : '通知偏好按当前服务实例保存在本浏览器，不随账号跨设备同步。'}
        </p>
      </div>

      <div className="mx-auto w-full max-w-3xl space-y-5 p-3 sm:p-6">
        {/* 1. 通道与权限状态 */}
        <section
          className="space-y-4 rounded-2xl border border-border bg-card p-4 shadow-[var(--shadow-keiko-sm)] sm:p-5"
          aria-labelledby="notifications-channel-heading"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <h2 id="notifications-channel-heading" className="text-[14px] font-semibold">通知通道状态</h2>
              <Badge variant={capInfo.variant} className="text-[11px]">{capInfo.badge}</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {capability === 'web-default' && (
                <Button type="button" size="sm" onClick={() => { void handleRequestPermission() }}>
                  <Bell className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  开启浏览器通知
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={testing}
                onClick={() => { void handleTest() }}
              >
                <Send className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                {testing ? '发送中…' : '发送测试通知'}
              </Button>
            </div>
          </div>

          <div className="flex items-start gap-2.5 rounded-xl border border-border/70 bg-secondary/35 p-3 text-[12px] leading-5 text-muted-foreground">
            {capInfo.tone === 'ok' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
            ) : capInfo.tone === 'warn' ? (
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
            ) : (
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span>{capInfo.description}</span>
          </div>

          {feedback && (
            <p className="text-[12px] text-muted-foreground" role="status">{feedback}</p>
          )}
          {error && (
            <p className="text-[12px] text-destructive" role="alert">{error}</p>
          )}
        </section>

        {/* 2. 总开关与触发策略 */}
        <section
          className="space-y-4 rounded-2xl border border-border bg-card p-4 shadow-[var(--shadow-keiko-sm)] sm:p-5"
          aria-labelledby="notifications-delivery-heading"
        >
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-start gap-2.5">
              {preferences.enabled
                ? <Bell className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                : <BellOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
              <div>
                <h2 id="notifications-delivery-heading" className="text-[14px] font-semibold">启用消息通知</h2>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  关闭后停止系统弹窗、提示音与角标计数，仅保留侧栏实时运行状态。
                </p>
              </div>
            </div>
            <input
              type="checkbox"
              aria-label="启用消息通知"
              checked={preferences.enabled}
              disabled={saving}
              onChange={(event) => { void applyPatch({ enabled: event.target.checked }) }}
              className="h-4 w-4 shrink-0 accent-primary cursor-pointer"
            />
          </div>

          <div className={`space-y-4 border-t border-border pt-4 ${preferences.enabled ? '' : 'opacity-55 pointer-events-none'}`}>
            <div className="space-y-2">
              <label htmlFor="notifications-trigger-policy" className="block text-[13px] font-medium">
                前台使用时的提醒时机
              </label>
              <select
                id="notifications-trigger-policy"
                value={preferences.triggerPolicy}
                disabled={saving || !preferences.enabled}
                onChange={(event) => {
                  void applyPatch({ triggerPolicy: event.target.value as NotificationTriggerPolicy })
                }}
                className="h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50"
              >
                {TRIGGER_POLICY_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>{item.label}</option>
                ))}
              </select>
              <p className="text-[12px] text-muted-foreground">
                {TRIGGER_POLICY_OPTIONS.find((item) => item.value === preferences.triggerPolicy)?.description}
              </p>
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-border/70 pt-4">
              <div>
                <p className="text-[13px] font-medium">通知提示音</p>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  {isDesktop
                    ? '开启后使用操作系统默认通知提示音；关闭则静默弹出通知。'
                    : '触发提醒时播放轻量提示音（受浏览器自动播放策略约束）。'}
                </p>
              </div>
              <input
                type="checkbox"
                aria-label="通知提示音"
                checked={preferences.soundEnabled}
                disabled={saving || !preferences.enabled}
                onChange={(event) => { void applyPatch({ soundEnabled: event.target.checked }) }}
                className="h-4 w-4 shrink-0 accent-primary cursor-pointer"
              />
            </div>

            <div className="flex items-center justify-between gap-4 border-t border-border/70 pt-4">
              <div>
                <p className="text-[13px] font-medium">通知正文展示内容摘要</p>
                <p className="mt-0.5 text-[12px] text-muted-foreground">
                  关闭后仅展示会话名与事件类型，隐藏具体工具参数、提问正文与回复摘录，适合投屏或公共环境。
                </p>
              </div>
              <input
                type="checkbox"
                aria-label="通知正文展示内容摘要"
                checked={preferences.showPreview}
                disabled={saving || !preferences.enabled}
                onChange={(event) => { void applyPatch({ showPreview: event.target.checked }) }}
                className="h-4 w-4 shrink-0 accent-primary cursor-pointer"
              />
            </div>
          </div>
        </section>

        {/* 3. 事件类型细粒度开关 */}
        <section
          className={`space-y-4 rounded-2xl border border-border bg-card p-4 shadow-[var(--shadow-keiko-sm)] sm:p-5 ${preferences.enabled ? '' : 'opacity-55 pointer-events-none'}`}
          aria-labelledby="notifications-events-heading"
        >
          <div>
            <h2 id="notifications-events-heading" className="text-[14px] font-semibold">通知事件类型</h2>
            <p className="mt-0.5 text-[12px] text-muted-foreground">
              按需选择需要触发提醒与计数的任务事件。
            </p>
          </div>

          <div className="divide-y divide-border/70 border-t border-border">
            {EVENT_TOGGLES.map((item) => (
              <label
                key={item.key}
                className="flex cursor-pointer items-center justify-between gap-4 py-3 first:pt-3.5 last:pb-0"
              >
                <div>
                  <p className="text-[13px] font-medium">{item.label}</p>
                  <p className="mt-0.5 text-[12px] text-muted-foreground">{item.description}</p>
                </div>
                <input
                  type="checkbox"
                  checked={preferences.events[item.key]}
                  disabled={saving || !preferences.enabled}
                  onChange={(event) => {
                    void applyPatch({ events: { [item.key]: event.target.checked } })
                  }}
                  className="h-4 w-4 shrink-0 accent-primary cursor-pointer"
                />
              </label>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
