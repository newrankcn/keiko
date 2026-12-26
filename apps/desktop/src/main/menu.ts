import { Menu, shell } from 'electron'
import type { DesktopRuntimeEnvironment } from './env.js'
import type { DesktopUpdater } from './updater.js'
import type { MainWindowManager } from './window-manager.js'

/**
 * 安装原生应用菜单：
 * - macOS 必须显式注册标准 Edit 菜单以保证 Cmd+C/V/X/A/Z 在渲染进程与终端组件中正常工作；
 * - Windows 隐藏顶部传统菜单栏（保留快捷键），使界面更简洁。
 */
export function installApplicationMenu(
  runtimeEnv: DesktopRuntimeEnvironment,
  updater: DesktopUpdater,
  windowManager: MainWindowManager,
  onQuitRequested: () => void,
): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null)
    return
  }

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: runtimeEnv.appDisplayName,
      submenu: [
        { role: 'about', label: `关于 ${runtimeEnv.appDisplayName}` },
        {
          label: '检查更新…',
          click: () => { void updater.checkForUpdates() },
        },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${runtimeEnv.appDisplayName}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        {
          label: `退出 ${runtimeEnv.appDisplayName}`,
          accelerator: 'Command+Q',
          click: () => onQuitRequested(),
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '拷贝' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { role: 'toggleDevTools', label: '切换开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '进入全屏幕' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        {
          label: `打开主窗口`,
          accelerator: 'Command+0',
          click: () => { void windowManager.showOrCreate() },
        },
        { role: 'close', label: '关闭窗口' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '打开数据目录',
          click: () => { void shell.openPath(runtimeEnv.dataRoot) },
        },
        {
          label: 'GitHub 仓库',
          click: () => { void shell.openExternal('https://github.com/newrankcn/keiko') },
        },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
