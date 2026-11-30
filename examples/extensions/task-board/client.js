import { createElement } from 'react'
import { TaskBoard } from './view.js'

/** Client 注册详情标签，命令调用绑定同包 Host。 */
export function activate({ ui, commands, signal }) {
  ui.registerView({ slot: 'sidebar.right.tab', contractVersion: 1, id: 'board', title: '任务看板',
    component: () => createElement(TaskBoard, { commands, signal }) })
}
