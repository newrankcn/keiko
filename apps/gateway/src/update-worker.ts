#!/usr/bin/env node

import { runWebUpdateWorker } from './infrastructure/web-update-worker.js'
import { runServiceUninstallWorker } from './infrastructure/service-uninstall.js'
import { redactSensitiveText } from './infrastructure/file-logger.js'
import { currentUpdateWorkerArtifact } from './infrastructure/update-worker-artifact.js'

/**
 * 独立更新与完整卸载协调器的精简进程入口。
 * 仅加载更新/卸载所需的轻量基础设施与 @keiko/protocol，不依赖数据库、HTTP 服务、Pi 或 TypeScript。
 */
async function main(argv = process.argv.slice(2)): Promise<number> {
  if (!currentUpdateWorkerArtifact()?.description) {
    console.error('Keiko: 独立协调器必须由受管更新/卸载副本中的随附 Node 运行。')
    return 1
  }
  const command = argv[0]
  if (command === '__web-update-run' || command === '__desktop-update-resume') {
    if (argv.length !== 3) {
      console.error('Keiko: 无效的独立更新协调器参数。')
      return 1
    }
    try {
      return await runWebUpdateWorker(argv[1]!, argv[2]!, command === '__desktop-update-resume')
    } catch (error) {
      const reason = error instanceof Error ? error.message : '更新入口失败。'
      console.error(redactSensitiveText('Keiko: ' + reason))
      console.error('Keiko: inspect runtime/update.json and the operation update.log')
      return 1
    }
  }
  if (command === '__uninstall-service-run') {
    if (argv.length !== 2) {
      console.error('Keiko: 无效的完整卸载协调器参数。')
      return 1
    }
    try {
      return await runServiceUninstallWorker(argv[1]!)
    } catch (error) {
      const reason = error instanceof Error ? error.message : '完整卸载协调器失败。'
      console.error(redactSensitiveText('Keiko: ' + reason))
      return 1
    }
  }
  console.error(`Keiko: 独立协调器不支持命令：${command ?? '(empty)'}`)
  return 1
}

try { process.exit(await main()) }
catch (error) {
  console.error(redactSensitiveText(error instanceof Error ? error.message : String(error)))
  process.exit(1)
}
