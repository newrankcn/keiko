import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'electron-vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

/**
 * Keiko Desktop 构建配置：
 * - main：ESM 格式，负责窗口、托盘、Gateway 托管、原生通知与自动更新；
 * - preload：CJS 格式（.cjs），适配 Electron sandbox: true 沙箱约束；
 * - renderer：仅打包内置轻量壳层状态页（src/shell），主业务界面直接加载本机 Gateway 托管的 apps/web。
 */
export default defineConfig({
  main: {
    build: {
      outDir: 'out/main',
      externalizeDeps: {
        exclude: ['@keiko/protocol'],
      },
      rollupOptions: {
        input: {
          index: path.resolve(rootDir, 'src/main/index.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: path.resolve(rootDir, 'src/preload/index.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    root: path.resolve(rootDir, 'src/shell'),
    build: {
      outDir: path.resolve(rootDir, 'out/renderer'),
      rollupOptions: {
        input: {
          index: path.resolve(rootDir, 'src/shell/index.html'),
        },
      },
    },
  },
})
