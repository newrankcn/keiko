import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router'
import { App } from './app/App.js'
import { getDesktopBridge } from './models/desktop/bridge.js'
import { webBasePath } from './models/gateway/api.js'
import { initTheme } from './models/theme/theme-store.js'
import './index.css'
import './reference-highlight.css'

initTheme()
const desktopPlatform = getDesktopBridge()?.platform
if (desktopPlatform) {
  document.documentElement.dataset.keikoDesktopPlatform = desktopPlatform
}

// 浏览器使用普通路径；Electron 通过 file:// 加载时使用 Hash 路由。
const Router = window.location.protocol === 'file:' ? HashRouter : BrowserRouter

const rootElement = document.getElementById('root')
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <Router basename={webBasePath}>
        <App />
      </Router>
    </React.StrictMode>
  )
}
