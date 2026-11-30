import { createElement, useState } from 'react'
import type { ClientExtensionContext, SettingsSectionProps } from '@keiko/extension-api'

/** React 组件由宿主渲染，React 保持 external。 */
export function activate({ ui }: ClientExtensionContext) {
  ui.registerView({ slot: 'settings.section', contractVersion: 1, id: 'react-panel', title: 'React 示例', component: Panel })
}

function Panel({ locale, theme }: SettingsSectionProps) {
  const [count, setCount] = useState(0)
  return createElement('section', { lang: locale, 'data-theme': theme },
    createElement('button', { onClick: () => setCount((value) => value + 1) }, String(count)))
}
