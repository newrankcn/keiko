import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../../apps/gateway/native/windows-service.c', import.meta.url));
const toolchains = new Map();
const imports = {
  kernel32: ['GetCommandLineW', 'LocalFree', 'GetLastError', 'ExitProcess', 'CreateFileW', 'WriteFile',
    'CloseHandle', 'CreateJobObjectW', 'SetInformationJobObject', 'AssignProcessToJobObject',
    'CreateProcessW', 'ResumeThread', 'TerminateProcess', 'WaitForSingleObject', 'GetExitCodeProcess',
    'QueryInformationJobObject', 'TerminateJobObject', 'Sleep'],
  shell32: ['CommandLineToArgvW'],
};

/** 从 VS 环境选择同目录的编译工具，并确认本源码需要的 C 标准头文件可用。 */
function msvcFromEnvironment(arch, env) {
  const variable = (name) => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const root = variable('VCToolsInstallDir');
  if (!root || !path.isAbsolute(root)) return;
  const includes = (variable('INCLUDE') ?? '').split(';').map((directory) => directory.trim().replace(/^"|"$/g, ''));
  if (!['stddef.h', 'stdint.h'].every((header) => includes.some((directory) =>
    path.isAbsolute(directory) && fs.existsSync(path.join(directory, header))))) return;
  const hosts = process.arch === 'arm64' ? ['arm64', 'x64', 'x86'] : ['x64', 'x86'];
  for (const host of hosts) {
    const bin = path.join(root, 'bin', `Host${host}`, arch);
    if (!['cl.exe', 'lib.exe', 'link.exe'].every((name) => fs.existsSync(path.join(bin, name)))) continue;
    return { kind: 'MSVC', compiler: path.join(bin, 'cl.exe'), librarian: path.join(bin, 'lib.exe'),
      linker: path.join(bin, 'link.exe'), env };
  }
}

/** 自动发现 VS 安装并仅在子进程初始化环境；UTF-16 保留中文路径，不修改终端或系统变量。 */
function findMsvc(arch) {
  const current = msvcFromEnvironment(arch, process.env);
  if (current) return current;
  const installations = new Set([process.env.VSINSTALLDIR].filter(Boolean));
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || process.env.ProgramFiles || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio/Installer/vswhere.exe');
  if (fs.existsSync(vswhere)) {
    const result = spawnSync(vswhere, ['-products', '*', '-property', 'installationPath', '-utf8'],
      { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
    if (result.error || result.signal || result.status !== 0) throw new Error('vswhere 未能读取 Visual Studio 安装位置');
    for (const directory of result.stdout.trim().split(/\r?\n/)) if (path.isAbsolute(directory)) installations.add(directory);
  }
  const host = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = host === arch ? arch : `${host}_${arch}`;
  for (const directory of installations) {
    const vcvars = path.join(directory, 'VC/Auxiliary/Build/vcvarsall.bat');
    if (!fs.existsSync(vcvars)) continue;
    const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/u', '/s', '/c',
      `"call "${vcvars}" ${target} >nul && set"`],
    { encoding: 'utf16le', windowsHide: true, windowsVerbatimArguments: true, timeout: 30_000 });
    if (result.error || result.signal || result.status !== 0) continue;
    const env = {};
    for (const line of result.stdout.split(/\r?\n/)) {
      const separator = line.indexOf('=');
      // 跳过 cmd 的 =C: 等目录状态；完整环境可能含凭据，不能打印。
      if (separator > 0) env[line.slice(0, separator)] = line.slice(separator + 1);
    }
    const prepared = msvcFromEnvironment(arch, env);
    if (prepared) return prepared;
  }
}

/** 非 Windows 宿主或缺少 MSVC 时预检 LLVM；区分工具缺失与执行失败。 */
function checkLlvm() {
  for (const tool of ['clang', 'llvm-dlltool', 'lld-link']) {
    const args = tool === 'llvm-dlltool' ? ['--help'] : ['--version'];
    const result = spawnSync(tool, args, { encoding: 'utf8', windowsHide: true });
    if (result.error?.code === 'ENOENT') {
      throw new Error(`Windows service launcher requires LLVM tool on PATH: ${tool}`);
    }
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
    // llvm-dlltool 不提供 --version，部分版本打印帮助后退出码为 1；仅认可其自身帮助输出。
    const dlltoolHelp = tool === 'llvm-dlltool' && result.status === 1 && /^OVERVIEW: llvm-dlltool\r?$/m.test(output);
    if (result.error || result.signal || (result.status !== 0 && !dlltoolHelp)) {
      throw new Error(`Windows service launcher LLVM tool check failed: ${tool} ${args.join(' ')}\n` +
        (result.error?.message || output || `Exit: ${result.signal ?? result.status}`));
    }
  }
  return { kind: 'LLVM', compiler: 'clang', librarian: 'llvm-dlltool', linker: 'lld-link', env: process.env };
}

/** 按目标架构只读预检并缓存工具链；Windows 优先 MSVC，其余宿主用 LLVM 交叉编译。 */
export function checkWindowsServiceToolchain(arch = process.arch) {
  if (!['x64', 'arm64'].includes(arch)) throw new Error(`Unsupported Windows service architecture: ${arch}`);
  if (toolchains.has(arch)) return toolchains.get(arch);
  let toolchain, msvcError;
  if (process.platform === 'win32') {
    try { toolchain = findMsvc(arch); }
    catch (error) { msvcError = error; }
  }
  if (!toolchain) {
    try { toolchain = checkLlvm(); }
    catch (error) {
      if (process.platform !== 'win32') throw error;
      throw new Error(`Windows 服务启动器工具链不可用（${arch}）：未发现完整的 MSVC C++ 工具及标准头文件` +
        `${msvcError ? `；${msvcError.message}` : ''}。已自动检查 VS 环境和安装位置，无需修改系统 PATH。\nLLVM 回退失败：${error.message}`);
    }
  }
  toolchains.set(arch, toolchain);
  console.log(`Windows 服务启动器工具链：${toolchain.kind} (${arch})`);
  return toolchain;
}

/** 使用已选择的目标工具链编译 GUI 启动器；只导入系统 DLL，不链接 CRT，不执行目标程序。 */
export function buildWindowsServiceLauncher(arch, output, work, sourceFile = source) {
  const toolchain = checkWindowsServiceToolchain(arch);
  const options = { stdio: 'inherit', windowsHide: true, env: toolchain.env };
  const machine = arch === 'x64' ? 'x64' : 'arm64';
  const target = arch === 'x64' ? 'x86_64-pc-windows-msvc' : 'aarch64-pc-windows-msvc';
  const object = path.join(work, 'windows-service.obj');
  const libraries = Object.entries(imports).map(([name, symbols]) => {
    const definition = path.join(work, `${name}.def`);
    const library = path.join(work, `${name}.lib`);
    fs.writeFileSync(definition, `LIBRARY ${name}.dll\nEXPORTS\n${symbols.join('\n')}\n`);
    execFileSync(toolchain.librarian, toolchain.kind === 'MSVC'
      ? ['/nologo', `/machine:${machine}`, `/def:${definition}`, `/out:${library}`]
      : ['-m', arch === 'x64' ? 'i386:x86-64' : 'arm64', '-d', definition, '-l', library], options);
    return library;
  });
  if (toolchain.kind === 'MSVC') {
    // 源码含中文注释；显式 UTF-8 避免代码页 936 下的 C4819 被 /WX 视为错误。
    execFileSync(toolchain.compiler, ['/nologo', '/utf-8', '/std:c11', '/O1', '/W4', '/WX', '/GS-', '/Zl',
      '/c', sourceFile, `/Fo${object}`], options);
  } else {
    execFileSync(toolchain.compiler, ['-target', target, '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror',
      '-ffreestanding', '-fno-builtin', '-fno-stack-protector', '-c', sourceFile, '-o', object], options);
  }
  execFileSync(toolchain.linker, [`/machine:${machine}`, '/subsystem:windows', '/entry:keikoServiceMain',
    '/nodefaultlib', '/dynamicbase', '/nxcompat',
    ...(toolchain.kind === 'MSVC' ? ['/nologo', '/Brepro', '/incremental:no'] : ['/timestamp:0']),
    `/out:${output}`, object, ...libraries], options);
  fs.chmodSync(output, 0o755);
}
