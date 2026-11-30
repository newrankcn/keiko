import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router'
import { App } from './app/App.js'
import { webBasePath } from './models/gateway/api.js'
import { initTheme } from './models/theme/theme-store.js'
import './index.css'

initTheme()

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
