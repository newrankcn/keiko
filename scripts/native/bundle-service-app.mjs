import fs from 'node:fs';
import path from 'node:path';
import { createRequire, isBuiltin } from 'node:module';

/**
 * 完整服务包内保留在 app/node_modules/ 的外部运行包清单。
 * 仅包含原生 .node 二进制、.wasm 资产或需要独立 CLI/子模块解析的工具链；
 * 其余 230+ 纯 JS 生产依赖全部合并打包进 app/dist/ 的 5 个运行入口。
 */
export const SERVICE_EXTERNAL_PACKAGES = Object.freeze([
  'better-sqlite3',
  '@lydell/node-pty',
  '@earendil-works/pi-tui',
  '@silvia-odwyer/photon-node',
  'quickjs-wasi',
  'npm',
]);

const NODE_ESM_BANNER =
  "import { createRequire as __keikoCreateRequire } from 'node:module';\n" +
  "import { fileURLToPath as __keikoFileURLToPath } from 'node:url';\n" +
  "import { dirname as __keikoDirname } from 'node:path';\n" +
  'const require = __keikoCreateRequire(import.meta.url);\n' +
  'const __keikoFilename = __keikoFileURLToPath(import.meta.url);\n' +
  'const __keikoDirnameValue = __keikoDirname(__keikoFilename);\n';

const NODE_ESM_DEFINE = Object.freeze({
  __filename: '__keikoFilename',
  __dirname: '__keikoDirnameValue',
  PI_BUNDLED_NODE: 'true',
});

const STATIC_ROOT_FILE_PATTERN = /^(?:package\.json|(?:license|licence|notice|copying|readme)(?:\.[^/]+)?)$/i;

/** 判断模块标识符是否属于允许保留的外部包或其子路径。 */
export function isAllowedServiceExternal(specifier, externals = SERVICE_EXTERNAL_PACKAGES) {
  if (isBuiltin(specifier)) return true;
  return externals.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`));
}

/**
 * 将已核验的完整服务生产树打包为精简运行布局：
 * 1. 使用仓库锁定的 esbuild 将 cli、extension-host、telemetry worker 与 Pi 随附 worker 分别打包为单文件 ESM；
 * 2. 校验输出 metafile，确保除 Node 内置模块与 SERVICE_EXTERNAL_PACKAGES 外不存在遗漏的外部依赖；
 * 3. 复制 Web、Drizzle SQL、内置 Skill、已独立打包的 Worker 与许可等静态资产；
 * 4. 外部原生/工具包由调用方通过 planProductionTree().copyExternalsTo() 单独写入 app/node_modules/。
 *
 * @param {object} options 打包选项
 * @param {string} options.stagedAppDir 包含完整 dist/ 与完整 node_modules/ 的临时生产目录
 * @param {string} options.outputAppDir 输出的精简 app/ 目录
 * @param {string} options.repoRoot 仓库根目录（用于加载锁定的 esbuild）
 * @param {readonly string[]} [options.externals] 允许保留在 node_modules 的外部包列表
 * @returns {Promise<{ entries: Array<{ outfile: string; bytes: number }> }>}
 */
export async function bundleServiceApp({
  stagedAppDir,
  outputAppDir,
  repoRoot,
  externals = SERVICE_EXTERNAL_PACKAGES,
}) {
  const stagedRoot = fs.realpathSync(stagedAppDir);
  const requireFromGateway = createRequire(path.join(repoRoot, 'apps/gateway/package.json'));
  const { build } = requireFromGateway('esbuild');

  fs.mkdirSync(path.join(outputAppDir, 'dist'), { recursive: true });

  const wsClientPlugin = createWsClientInlinePlugin(stagedRoot);
  const entrySpecs = [
    {
      name: 'cli',
      entry: path.join(stagedRoot, 'dist/cli.js'),
      outfile: path.join(outputAppDir, 'dist/cli.js'),
      banner: NODE_ESM_BANNER,
      define: NODE_ESM_DEFINE,
      externals,
      plugins: [wsClientPlugin],
      executable: true,
      forbidImportMeta: false,
    },
    {
      name: 'extension-host-entry',
      entry: path.join(stagedRoot, 'dist/extension-host-entry.js'),
      outfile: path.join(outputAppDir, 'dist/extension-host-entry.js'),
      banner: NODE_ESM_BANNER,
      define: NODE_ESM_DEFINE,
      externals,
      plugins: [],
      executable: false,
      forbidImportMeta: false,
    },
    {
      name: 'telemetry-storage-worker',
      entry: path.join(stagedRoot, 'dist/infrastructure/telemetry/storage-worker.js'),
      outfile: path.join(outputAppDir, 'dist/infrastructure/telemetry/storage-worker.js'),
      banner: NODE_ESM_BANNER,
      define: NODE_ESM_DEFINE,
      externals,
      plugins: [],
      executable: false,
      forbidImportMeta: false,
    },
    {
      name: 'codemode-worker',
      entry: path.join(stagedRoot, 'node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/worker.js'),
      outfile: path.join(outputAppDir, 'dist/codemode-worker.js'),
      banner: undefined,
      define: { PI_BUNDLED_NODE: 'true' },
      // codemode-worker 运行于 data: URL Worker 线程，不得依赖相对路径或磁盘外部包。
      externals: [],
      plugins: [],
      executable: false,
      forbidImportMeta: true,
    },
    {
      name: 'image-resize-worker',
      entry: path.join(stagedRoot, 'node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js'),
      outfile: path.join(outputAppDir, 'dist/image-resize-worker.js'),
      banner: NODE_ESM_BANNER,
      define: NODE_ESM_DEFINE,
      externals,
      plugins: [],
      executable: false,
      forbidImportMeta: false,
    },
  ];

  const entries = [];
  for (const spec of entrySpecs) {
    if (!fs.existsSync(spec.entry)) {
      throw new Error(`服务包打包缺少入口文件（${spec.name}）：${spec.entry}`);
    }
    fs.mkdirSync(path.dirname(spec.outfile), { recursive: true });
    const result = await build({
      absWorkingDir: stagedRoot,
      entryPoints: [spec.entry],
      outfile: spec.outfile,
      bundle: true,
      splitting: false,
      platform: 'node',
      target: 'node24',
      format: 'esm',
      treeShaking: true,
      legalComments: 'eof',
      external: [...spec.externals],
      ...(spec.banner ? { banner: { js: spec.banner } } : {}),
      define: { ...spec.define },
      plugins: spec.plugins,
      metafile: true,
      write: false,
    });

    if (result.outputFiles.length !== 1) {
      throw new Error(`服务包入口 ${spec.name} 必须生成单个输出文件，实际生成 ${result.outputFiles.length} 个。`);
    }
    const unexpectedImports = collectUnexpectedExternalImports(
      result.metafile,
      spec.externals,
      stagedRoot,
      spec.forbidImportMeta,
    );
    if (unexpectedImports.length > 0) {
      throw new Error(`服务包入口 ${spec.name} 存在未纳入 external 白名单的外部依赖：${unexpectedImports.join(', ')}`);
    }

    const [output] = result.outputFiles;
    if (spec.forbidImportMeta && /\bimport\.meta\b/.test(output.text)) {
      throw new Error(`服务包入口 ${spec.name} 包含 import.meta，无法在 data: URL Worker 中执行。`);
    }
    fs.writeFileSync(spec.outfile, output.contents);
    if (spec.executable) fs.chmodSync(spec.outfile, 0o755);
    entries.push({ outfile: path.relative(outputAppDir, spec.outfile).split(path.sep).join('/'), bytes: output.contents.length });
  }

  copyStaticAppAssets(stagedRoot, outputAppDir);
  return { entries };
}

/**
 * 在打包期将 ws-client.js 替换为静态导入与 @fastify/websocket 同源的 ws 模块，
 * 避免打包后 node_modules/@fastify/websocket 不存在导致运行时解析失败。
 */
function createWsClientInlinePlugin(stagedRoot) {
  const wsClientFile = path.join(stagedRoot, 'dist/infrastructure/browser/ws-client.js');
  const wsClientReal = fs.existsSync(wsClientFile) ? fs.realpathSync(wsClientFile) : null;
  const fastifyWsDir = path.join(stagedRoot, 'node_modules/@fastify/websocket');
  return {
    name: 'keiko-inline-ws-client',
    setup(pluginBuild) {
      if (!wsClientReal) return;
      pluginBuild.onLoad({ filter: /ws-client\.js$/ }, (args) => {
        if (fs.realpathSync(args.path) !== wsClientReal) return null;
        if (!fs.existsSync(path.join(fastifyWsDir, 'package.json'))) {
          throw new Error(`服务包打包缺少 @fastify/websocket，无法内联 ws 客户端：${fastifyWsDir}`);
        }
        return {
          contents: "import WebSocket from 'ws';\nexport function loadWsClient() { return WebSocket; }\n",
          resolveDir: fastifyWsDir,
          loader: 'js',
        };
      });
    },
  };
}

function extractPackageName(specifier) {
  if (specifier.startsWith('@')) {
    const [scope, name] = specifier.split('/');
    return scope && name ? `${scope}/${name}` : specifier;
  }
  return specifier.split('/')[0];
}

function collectUnexpectedExternalImports(metafile, allowedExternals, stagedRoot, strictAll) {
  const unexpected = new Set();
  for (const output of Object.values(metafile?.outputs ?? {})) {
    for (const imp of output.imports ?? []) {
      if (!imp.external) continue;
      if (isAllowedServiceExternal(imp.path, allowedExternals)) continue;
      // data: URL Worker 严禁任何非内置外部引用；普通入口仅放行未安装的可选动态 require（如 ws 的 bufferutil）。
      if (strictAll || imp.kind === 'import-statement') {
        unexpected.add(imp.path);
        continue;
      }
      const pkgName = extractPackageName(imp.path);
      if (fs.existsSync(path.join(stagedRoot, 'node_modules', pkgName))) {
        unexpected.add(imp.path);
      }
    }
  }
  return [...unexpected].sort();
}

/** 复制 Gateway 运行期直接读取的静态资源与清单，不复制松散的 dist/*.js 与全量 node_modules。 */
function copyStaticAppAssets(stagedRoot, outputAppDir) {
  for (const name of fs.readdirSync(stagedRoot)) {
    if (!STATIC_ROOT_FILE_PATTERN.test(name)) continue;
    const src = path.join(stagedRoot, name);
    if (!fs.lstatSync(src).isFile()) continue;
    fs.copyFileSync(src, path.join(outputAppDir, name));
  }

  const updateWorker = path.join(stagedRoot, 'dist/update-worker.mjs');
  if (!fs.existsSync(updateWorker)) {
    throw new Error(`服务包缺少独立更新协调器：${updateWorker}`);
  }
  fs.copyFileSync(updateWorker, path.join(outputAppDir, 'dist/update-worker.mjs'));

  // 无需重新打包解析器或在生产树安装其依赖；保留旧冻结业务输入的装配能力。
  if (fs.existsSync(path.join(stagedRoot, 'dist/infrastructure/attachment-document-reader.js'))) {
    for (const resource of ['dist/attachment-document-worker.mjs', 'dist/attachment-document-NOTICES.md']) {
      const src = path.join(stagedRoot, resource);
      if (!fs.existsSync(src)) throw new Error(`服务包缺少文档读取资源：${resource}`);
      fs.copyFileSync(src, path.join(outputAppDir, resource));
    }
  }

  for (const relativeDir of ['dist/web', 'drizzle', 'skills']) {
    const src = path.join(stagedRoot, relativeDir);
    if (!fs.existsSync(src)) {
      throw new Error(`服务包缺少必需静态资源目录：${relativeDir}`);
    }
    fs.cpSync(src, path.join(outputAppDir, relativeDir), { recursive: true, dereference: true });
  }

  const manifestHelper = path.join(stagedRoot, 'native/manifest.cjs');
  if (fs.existsSync(manifestHelper)) {
    fs.mkdirSync(path.join(outputAppDir, 'native'), { recursive: true });
    fs.copyFileSync(manifestHelper, path.join(outputAppDir, 'native/manifest.cjs'));
  }
}
