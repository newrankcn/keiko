import { createElement, useEffect, useRef } from 'react'
import { createApp, h, shallowRef } from 'vue'
import type { ClientExtensionContext, SettingsSectionProps } from '@keiko/extension-api'

/** 作者把 Vue 打包进 Client 模块，保留宿主 React 为 external。 */
export function activate({ ui }: ClientExtensionContext) {
  ui.registerView({ slot: 'settings.section', contractVersion: 1, id: 'vue-panel', title: 'Vue 示例', component: Panel })
}

function Panel(props: SettingsSectionProps) {
  const root = useRef<HTMLDivElement>(null)
  const current = useRef(shallowRef(props))
  useEffect(() => { current.current.value = props }, [props])
  useEffect(() => {
    if (!root.current) return
    const app = createApp({ render: () => {
      const { locale, theme, extensionId } = current.current.value
      return h('section', { lang: locale, 'data-theme': theme }, extensionId)
    } })
    app.mount(root.current)
    return () => app.unmount()
  }, [])
  return createElement('div', { ref: root })
}
