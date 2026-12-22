import { defineConfig, loadEnv } from 'vite'
import type { Plugin } from 'vite'
import { isGatewayResponse } from '@keiko/protocol/gateway'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'node:path'
import fs from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { WEB_BUILD_TARGET } from './build-target.js'

/** 等待 Gateway 完成初始化，避免页面首批请求早于后端就绪；超时则终止 Vite 启动。 */
async function waitForGateway(gatewayTarget: string): Promise<void> {
  const deadline = Date.now() + 60_000
  console.info(`[vite] Waiting for Gateway at ${gatewayTarget}`)

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${gatewayTarget}/health`, {
        signal: AbortSignal.timeout(Math.min(1_000, deadline - Date.now())),
      })
      if (response.ok) {
        const result: unknown = await response.json()
        if (isGatewayResponse(result) && result.code === 0) {
          const health = result.data as { service?: string; ready?: boolean } | null
          if (health?.service === 'keiko-gateway' && health.ready === true) return
        }
      } else {
        await response.body?.cancel()
      }
    } catch {
      // Gateway 尚未监听或探测超时，继续等待至总期限。
    }
    await delay(250)
  }

  throw new Error(`Gateway at ${gatewayTarget} did not become ready within 60 seconds. Start the Gateway before the Web dev server.`)
}

/** 仅忽略完全由已知 Mermaid 大依赖触发的体积汇总告警；未知或混合来源及其他告警一律保留。 */
function ignoreKnownMermaidChunkWarning(): Plugin {
  let chunkLimit = 500
  let onlyKnownMermaidChunks = false

  return {
    name: 'ignore-known-mermaid-chunk-warning',
    apply: 'build',
    configResolved(config) {
      chunkLimit = config.build.chunkSizeWarningLimit
      const warn = config.logger.warn.bind(config.logger)
      // Vite reporter 直接调用 logger，Rollup 的 onwarn 无法拦截这条汇总提示。
      config.logger.warn = (message, options) => {
        const warningPrefix = `\n(!) Some chunks are larger than ${chunkLimit} kB after minification. Consider:\n`
        if (onlyKnownMermaidChunks && stripVTControlCharacters(message).startsWith(warningPrefix)) return
        warn(message, options)
      }
    },
    renderStart() {
      onlyKnownMermaidChunks = false
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const largeChunks = Object.values(bundle).filter((chunk) =>
          chunk.type === 'chunk' && Buffer.byteLength(chunk.code) > chunkLimit * 1000)
        onlyKnownMermaidChunks = largeChunks.length > 0 && largeChunks.every((chunk) => {
          if (chunk.type !== 'chunk') return false
          const moduleIds = Object.entries(chunk.modules)
            // ELK 同时使用 CommonJS 转换和动态 require 胶水；仅豁免这两个 Rollup 通用模块。
            .filter(([id, module]) => module.renderedLength > 0
              && id !== '\0commonjsHelpers.js'
              && id !== '\0commonjs-dynamic-modules')
            .map(([id]) => id.replaceAll('\\', '/'))
          return moduleIds.length > 0 && moduleIds.every((id) => {
            // 取最内层 node_modules，避免把 Mermaid 目录中的其他依赖误判为 Mermaid 本身。
            const boundary = id.lastIndexOf('/node_modules/')
            return boundary !== -1 && /^(?:mermaid|elkjs|@mermaid-js\/parser)\//.test(
              id.slice(boundary + '/node_modules/'.length))
          })
        })
      },
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  // 显式远端地址包含其部署前缀；省略时开发代理继续共用 PORT 与默认开发端口。
  const gatewayTarget = (loadEnv(mode, __dirname, 'VITE_KEIKO_GATEWAY_URL').VITE_KEIKO_GATEWAY_URL ||
    `http://127.0.0.1:${process.env.PORT || '16370'}`).replace(/\/+$/, '')
  return {
    // 入口 HTML 由 Gateway 按运行时 basePath 装配，动态资源相对模块地址加载。
    base: './',
    define: { __KEIKO_VERSION__: JSON.stringify(JSON.parse(fs.readFileSync(new URL('../gateway/package.json', import.meta.url), 'utf8')).version) },
    plugins: [
      {
        name: 'gateway-web-entry',
        apply: 'build',
        // 独立静态部署默认仍从根路径加载入口；Gateway 在返回 HTML 时添加运行时前缀。
        transformIndexHtml: { order: 'post', handler: (html) => html.replace(/((?:src|href)=["'])\.\/assets\//g, '$1/assets/') },
      },
      {
        name: 'wait-for-gateway',
        // Vite 等待此钩子完成后才监听端口，构建与预览不受影响。
        configureServer: () => waitForGateway(gatewayTarget),
      },
      react(),
      tailwindcss(),
      ignoreKnownMermaidChunkWarning(),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    build: {
      target: WEB_BUILD_TARGET,
      // 页面随 Gateway 一起发布；只清理 Web 目录，不触碰服务端编译产物。
      outDir: path.resolve(__dirname, '../gateway/dist/web'),
      emptyOutDir: true,
      rollupOptions: {
        output: {
          // 拆分基础框架、Markdown/KaTeX 渲染依赖与绘图依赖，避免入口与工作台共享分块膨胀；图表类型仍由 Mermaid 按需加载。
          manualChunks(id) {
            // 将公共虚拟辅助模块固定到首屏已加载的 react-vendor，避免入口反向静态依赖懒加载的 Markdown/Mermaid 分块。
            if (id === '\0vite/preload-helper.js' || id === '\0commonjsHelpers.js') {
              return 'react-vendor'
            }
            const moduleId = id.replaceAll('\\', '/')
            if (/\/node_modules\/(?:react|react-dom|scheduler|react-router|clsx)\//.test(moduleId)) {
              return 'react-vendor'
            }
            if (/\/node_modules\/katex\//.test(moduleId)) {
              return 'markdown-katex'
            }
            if (/\/node_modules\/(?:parse5|entities)\//.test(moduleId)) {
              return 'markdown-html'
            }
            if (/\/node_modules\/(?:streamdown|@streamdown\/(?:cjk|math)|remend|micromark(?:-[^/]+)?|mdast-[^/]+|hast-[^/]+|hastscript|unist-[^/]+|remark-[^/]+|rehype-[^/]+|unified|vfile(?:-[^/]+)?|property-information|markdown-table|trough|zwitch|bail|ccount|longest-streak|devlop|decode-named-character-reference|character-entities(?:-[^/]+)?|stringify-entities|comma-separated-tokens|space-separated-tokens|web-namespaces|html-void-elements|trim-lines)\//.test(moduleId)) {
              return 'markdown-engine'
            }
            if (/\/node_modules\/mermaid\/dist\/(?:mermaid\.core\.mjs|chunks\/mermaid\.core\/chunk-[^/]+\.mjs)$/.test(moduleId)) {
              return 'diagram-mermaid'
            }
            if (/\/node_modules\/(?:d3(?:-[^/]+)?|internmap|delaunator|robust-predicates)\//.test(moduleId)) {
              return 'diagram-d3'
            }
            if (/\/node_modules\/(?:es-toolkit|khroma|stylis|dompurify|roughjs|ts-dedent|dayjs|@braintree\/sanitize-url|lodash-es|marked|dagre-d3-es|@iconify\/utils|fastdom)\//.test(moduleId)) {
              return 'diagram-utils'
            }
          },
        },
      },
    },
    server: {
      // 自我开发期间关闭热更新，避免修改代码触发页面刷新。
      hmr: false,
      port: 16270,
      proxy: {
        '/v1/streams': { target: gatewayTarget, ws: true, changeOrigin: true },
        '/v1/terminal/stream': { target: gatewayTarget, ws: true, changeOrigin: true },
        '/v1/browser/stream': { target: gatewayTarget, ws: true, changeOrigin: true },
        '/v1': {
          target: gatewayTarget,
          changeOrigin: true,
        },
        '/health': {
          target: gatewayTarget,
          changeOrigin: true,
        },
      },
    },
  }
})
