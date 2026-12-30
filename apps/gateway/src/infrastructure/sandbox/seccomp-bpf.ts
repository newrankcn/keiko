/**
 * Linux x86_64 cBPF seccomp 过滤器字节码生成器。
 * 纯 TypeScript 确定性生成原始 `sock_filter[]` 二进制，无需原生 C/C++ addon，
 * 通过 extra fd 传给 `bwrap --seccomp <fd>`，在内核边界拦截危险 syscall、非必要 socket 协议族及 setsid/setpgid。
 */

/** Linux x86_64 审计架构标识 (`AUDIT_ARCH_X86_64`)。 */
export const AUDIT_ARCH_X86_64 = 0xc000003e

/** `struct seccomp_data` 字段偏移（字节）。 */
const SECCOMP_DATA_NR_OFFSET = 0
const SECCOMP_DATA_ARCH_OFFSET = 4
const SECCOMP_DATA_ARGS0_LO_OFFSET = 16

/** cBPF 指令码常量。 */
const BPF_LD_W_ABS = 0x20
const BPF_JMP_JEQ_K = 0x15
const BPF_RET_K = 0x06

/** seccomp 返回动作常量。 */
const SECCOMP_RET_KILL_PROCESS = 0x80000000
const SECCOMP_RET_ERRNO_EPERM = 0x00050001
const SECCOMP_RET_ALLOW = 0x7fff0000

/** Linux x86_64 `socket` 系统调用号。 */
export const LINUX_X86_64_SYS_SOCKET = 41

/** 沙盒内禁止使用的危险 socket 协议族（AF_KEY / AF_NETLINK / AF_PACKET / AF_ALG / AF_VSOCK）。 */
export const BLOCKED_SOCKET_FAMILIES = [15, 16, 17, 38, 40] as const

/**
 * 沙盒内统一拒绝（返回 EPERM）的 Linux x86_64 高危系统调用号列表。
 * 包含进程追踪、挂载/命名空间切换、内核模块、bpf/io_uring、密钥环、以及防止脱离进程组冻结的 setsid/setpgid。
 */
export const BLOCKED_LINUX_X86_64_SYSCALLS: Readonly<Record<string, number>> = {
  ptrace: 101,
  setpgid: 109,
  setsid: 112,
  pivot_root: 155,
  chroot: 161,
  mount: 165,
  umount2: 166,
  swapon: 167,
  swapoff: 168,
  reboot: 169,
  sethostname: 170,
  setdomainname: 171,
  iopl: 172,
  ioperm: 173,
  init_module: 175,
  delete_module: 176,
  kexec_load: 246,
  add_key: 248,
  request_key: 249,
  keyctl: 250,
  unshare: 272,
  perf_event_open: 298,
  open_by_handle_at: 304,
  setns: 308,
  process_vm_readv: 310,
  process_vm_writev: 311,
  kcmp: 312,
  finit_module: 313,
  kexec_file_load: 320,
  bpf: 321,
  userfaultfd: 323,
  io_uring_setup: 425,
  io_uring_enter: 426,
  io_uring_register: 427,
  open_tree: 428,
  move_mount: 429,
  fsopen: 430,
  fsconfig: 431,
  fsmount: 432,
  fspick: 433,
  mount_setattr: 442,
}

interface BpfInstruction {
  code: number
  jt: number
  jf: number
  k: number
}

/** 构造单条 cBPF 指令，强制校验跳转偏移在 uint8 范围内。 */
function insn(code: number, jt: number, jf: number, k: number): BpfInstruction {
  if (!Number.isInteger(jt) || jt < 0 || jt > 255 || !Number.isInteger(jf) || jf < 0 || jf > 255) {
    throw new Error(`Invalid BPF jump offset: jt=${jt}, jf=${jf}`)
  }
  return { code, jt, jf, k: k >>> 0 }
}

/**
 * 构建确定性的 Linux x86_64 seccomp cBPF 二进制程序（little-endian `struct sock_filter[]`）。
 * 布局：
 * 1. 校验 `seccomp_data.arch === AUDIT_ARCH_X86_64`，不匹配直接 `KILL_PROCESS`；
 * 2. 加载 `seccomp_data.nr`，匹配 `BLOCKED_LINUX_X86_64_SYSCALLS` 跳转至 `ERRNO(EPERM)`；
 * 3. 若 `nr === socket(41)`，检查 `args[0]` 是否命中禁止协议族，命中跳转至 `ERRNO(EPERM)`；
 * 4. 其余系统调用返回 `ALLOW`（由 bwrap 命名空间与只读挂载提供文件/网络边界）。
 */
export function buildLinuxX64SeccompBpf(): Buffer {
  const blockedNrs = Object.values(BLOCKED_LINUX_X86_64_SYSCALLS)
  const program: BpfInstruction[] = []

  // 指令 0: A = seccomp_data.arch
  program.push(insn(BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARCH_OFFSET))
  // 指令 1: if (arch == AUDIT_ARCH_X86_64) goto +1 else goto +0 (KILL)
  program.push(insn(BPF_JMP_JEQ_K, 1, 0, AUDIT_ARCH_X86_64))
  // 指令 2: RET KILL_PROCESS
  program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS))
  // 指令 3: A = seccomp_data.nr
  program.push(insn(BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_NR_OFFSET))

  // 计算尾端指令索引：
  // [blockedNrs 匹配区] + [socket 分支: 1 (jeq) + 1 (ld args[0]) + BLOCKED_SOCKET_FAMILIES.length (jeq)] + [ALLOW] + [EPERM]
  const socketBranchLength = 1 + 1 + BLOCKED_SOCKET_FAMILIES.length
  const denyIndex = 4 + blockedNrs.length + socketBranchLength + 1

  for (let i = 0; i < blockedNrs.length; i++) {
    const currentIndex = 4 + i
    const jumpToDeny = denyIndex - (currentIndex + 1)
    program.push(insn(BPF_JMP_JEQ_K, jumpToDeny, 0, blockedNrs[i]!))
  }

  // socket(41) 特殊分支：若不是 socket，直接跳过参数检查进入 ALLOW
  const skipSocketCheck = 1 + BLOCKED_SOCKET_FAMILIES.length
  program.push(insn(BPF_JMP_JEQ_K, 0, skipSocketCheck, LINUX_X86_64_SYS_SOCKET))
  // A = seccomp_data.args[0] (low 32 bits on little-endian x86_64)
  program.push(insn(BPF_LD_W_ABS, 0, 0, SECCOMP_DATA_ARGS0_LO_OFFSET))

  const familyStartIndex = program.length
  for (let i = 0; i < BLOCKED_SOCKET_FAMILIES.length; i++) {
    const currentIndex = familyStartIndex + i
    const jumpToDeny = denyIndex - (currentIndex + 1)
    program.push(insn(BPF_JMP_JEQ_K, jumpToDeny, 0, BLOCKED_SOCKET_FAMILIES[i]!))
  }

  // ALLOW (index = denyIndex - 1)
  program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW))
  // DENY EPERM (index = denyIndex)
  if (program.length !== denyIndex) {
    throw new Error(`Unexpected BPF deny instruction index: ${program.length} !== ${denyIndex}`)
  }
  program.push(insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM))

  const buffer = Buffer.alloc(program.length * 8)
  for (let i = 0; i < program.length; i++) {
    const item = program[i]!
    const offset = i * 8
    buffer.writeUInt16LE(item.code, offset)
    buffer.writeUInt8(item.jt, offset + 2)
    buffer.writeUInt8(item.jf, offset + 3)
    buffer.writeUInt32LE(item.k, offset + 4)
  }
  return buffer
}
