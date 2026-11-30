#include <stddef.h>
#include <stdint.h>

// 仅面向 Windows x64 / arm64 的 Win32 ABI，避免跨平台构建依赖 Windows SDK 或 CRT。
typedef uint32_t DWORD;
typedef int32_t BOOL;
typedef uint16_t WORD;
typedef uint16_t WCHAR;
typedef void *HANDLE;
typedef struct {
    DWORD length;
    void *descriptor;
    BOOL inherit;
} SECURITY_ATTRIBUTES;
typedef struct {
    DWORD cb;
    WCHAR *reserved, *desktop, *title;
    DWORD x, y, xSize, ySize, xChars, yChars, fill, flags;
    WORD show, reservedSize;
    void *reservedBytes;
    HANDLE input, output, error;
} STARTUPINFOW;
typedef struct {
    HANDLE process, thread;
    DWORD processId, threadId;
} PROCESS_INFORMATION;
typedef struct {
    int64_t processTime, jobTime;
    DWORD flags;
    size_t minWorkingSet, maxWorkingSet;
    DWORD activeProcesses;
    uintptr_t affinity;
    DWORD priority, scheduling;
} JOB_BASIC_LIMITS;
typedef struct {
    JOB_BASIC_LIMITS basic;
    uint64_t ioCounters[6];
    size_t processMemory, jobMemory, peakProcessMemory, peakJobMemory;
} JOB_EXTENDED_LIMITS;
typedef struct {
    int64_t totalUserTime, totalKernelTime, periodUserTime, periodKernelTime;
    DWORD pageFaults, totalProcesses, activeProcesses, terminatedProcesses;
} JOB_BASIC_ACCOUNTING;

_Static_assert(sizeof(void *) == 8 && sizeof(WCHAR) == 2, "Only 64-bit Windows is supported");
_Static_assert(sizeof(SECURITY_ATTRIBUTES) == 24 && sizeof(STARTUPINFOW) == 104 &&
    sizeof(PROCESS_INFORMATION) == 24 && sizeof(JOB_EXTENDED_LIMITS) == 144 &&
    sizeof(JOB_BASIC_ACCOUNTING) == 48, "Invalid Win32 ABI");

#define API __declspec(dllimport)
API WCHAR *GetCommandLineW(void);
API WCHAR **CommandLineToArgvW(const WCHAR *, int *);
API void *LocalFree(void *);
API DWORD GetLastError(void);
API __declspec(noreturn) void ExitProcess(DWORD);
API HANDLE CreateFileW(const WCHAR *, DWORD, DWORD, SECURITY_ATTRIBUTES *, DWORD, DWORD, HANDLE);
API BOOL WriteFile(HANDLE, const void *, DWORD, DWORD *, void *);
API BOOL CloseHandle(HANDLE);
API HANDLE CreateJobObjectW(SECURITY_ATTRIBUTES *, const WCHAR *);
API BOOL SetInformationJobObject(HANDLE, int, void *, DWORD);
API BOOL AssignProcessToJobObject(HANDLE, HANDLE);
API BOOL CreateProcessW(const WCHAR *, WCHAR *, SECURITY_ATTRIBUTES *, SECURITY_ATTRIBUTES *,
    BOOL, DWORD, void *, const WCHAR *, STARTUPINFOW *, PROCESS_INFORMATION *);
API DWORD ResumeThread(HANDLE);
API BOOL TerminateProcess(HANDLE, DWORD);
API DWORD WaitForSingleObject(HANDLE, DWORD);
API BOOL GetExitCodeProcess(HANDLE, DWORD *);
API BOOL QueryInformationJobObject(HANDLE, int, void *, DWORD, DWORD *);
API BOOL TerminateJobObject(HANDLE, DWORD);
API void Sleep(DWORD);

#define INVALID_HANDLE ((HANDLE)(intptr_t)-1)
#define GENERIC_READ 0x80000000
#define GENERIC_WRITE 0x40000000
#define FILE_SHARE_READ_WRITE 3
#define CREATE_ALWAYS 2
#define OPEN_EXISTING 3
#define FILE_ATTRIBUTE_NORMAL 0x80
#define CREATE_SUSPENDED 0x00000004
#define CREATE_NO_WINDOW 0x08000000
#define JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 0x00002000
#define JOB_OBJECT_EXTENDED_LIMIT_INFORMATION 9
#define JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION 1
#define STARTF_USESTDHANDLES 0x00000100
#define ERROR_INVALID_PARAMETER 87
#define ERROR_FILENAME_EXCED_RANGE 206
#define ERROR_PROCESS_ABORTED 1067
#define INFINITE 0xffffffff

static WCHAR command[32767];
static size_t commandLength;
static STARTUPINFOW startup;
static PROCESS_INFORMATION child;
static JOB_EXTENDED_LIMITS limits;

/** 写入启动失败的 Win32 错误码后退出；不弹窗，退出时 Job 句柄关闭会结束整棵进程树。 */
__declspec(noreturn) static void fail(DWORD error, HANDLE log) {
    if (log != INVALID_HANDLE) {
        static const char prefix[] = "Keiko service launcher failed, Win32 error: ";
        char digits[10];
        DWORD count = 0, written;
        DWORD value = error;
        do { digits[count++] = (char)('0' + value % 10); value /= 10; } while (value);
        WriteFile(log, prefix, sizeof(prefix) - 1, &written, NULL);
        while (count) WriteFile(log, &digits[--count], 1, &written, NULL);
        WriteFile(log, "\r\n", 2, &written, NULL);
    }
    ExitProcess(error ? error : 1);
}

static BOOL append(WCHAR character) {
    if (commandLength >= sizeof(command) / sizeof(command[0]) - 1) return 0;
    command[commandLength++] = character;
    return 1;
}

/** 按 Windows argv 规则重新引用参数，保留空格、引号及末尾反斜杠；超过系统长度上限即失败。 */
static BOOL quote(const WCHAR *value) {
    size_t slashes = 0;
    if (!append('"')) return 0;
    for (; *value; value++) {
        if (*value == '\\') { slashes++; continue; }
        size_t count = *value == '"' ? slashes * 2 + 1 : slashes;
        while (count--) if (!append('\\')) return 0;
        slashes = 0;
        if (!append(*value)) return 0;
    }
    slashes *= 2;
    while (slashes--) if (!append('\\')) return 0;
    return append('"');
}

/**
 * GUI 子系统入口：参数为 <控制台日志文件> <Gateway 可执行文件> [Gateway 参数...]。
 * 子进程挂入 Job 后才恢复执行；继承日志句柄但不创建控制台，根退出后仍核对整棵 Job。
 */
void keikoServiceMain(void) {
    int argc;
    WCHAR **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) fail(GetLastError(), INVALID_HANDLE);
    if (argc < 3) fail(ERROR_INVALID_PARAMETER, INVALID_HANDLE);

    static SECURITY_ATTRIBUTES security = { sizeof(security), NULL, 1 };
    // 每次启动覆盖控制台日志，保留最近一次启动错误；业务日志仍由 Gateway 自身管理。
    HANDLE log = CreateFileW(argv[1], GENERIC_WRITE, FILE_SHARE_READ_WRITE, &security,
        CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (log == INVALID_HANDLE) fail(GetLastError(), INVALID_HANDLE);
    for (int index = 2; index < argc; index++) {
        if ((index > 2 && !append(' ')) || !quote(argv[index])) fail(ERROR_FILENAME_EXCED_RANGE, log);
    }
    command[commandLength] = 0;

    HANDLE input = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ_WRITE, &security,
        OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (input == INVALID_HANDLE) fail(GetLastError(), log);
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) fail(GetLastError(), log);
    limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION, &limits,
        sizeof(limits))) fail(GetLastError(), log);

    startup.cb = sizeof(startup);
    startup.flags = STARTF_USESTDHANDLES;
    startup.input = input;
    startup.output = startup.error = log;
    if (!CreateProcessW(argv[2], command, NULL, NULL, 1, CREATE_NO_WINDOW | CREATE_SUSPENDED,
        NULL, NULL, &startup, &child)) fail(GetLastError(), log);
    if (!AssignProcessToJobObject(job, child.process)) {
        DWORD error = GetLastError();
        TerminateProcess(child.process, error);
        WaitForSingleObject(child.process, INFINITE);
        fail(error, log);
    }
    if (ResumeThread(child.thread) == INFINITE) fail(GetLastError(), log);
    LocalFree(argv);
    CloseHandle(child.thread);
    CloseHandle(input);

    if (WaitForSingleObject(child.process, INFINITE) != 0) fail(GetLastError(), log);
    DWORD exitCode;
    if (!GetExitCodeProcess(child.process, &exitCode)) fail(GetLastError(), log);
    CloseHandle(child.process);
    // 更新/服务根退出不等于其解压器、安装器或工具后代退出。保持 Job 直到确认空树，再允许系统任务终止。
    DWORD attempts = 0;
    BOOL cleanupRequested = 0;
    for (;;) {
        JOB_BASIC_ACCOUNTING accounting;
        if (!QueryInformationJobObject(job, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, &accounting,
            sizeof(accounting), NULL)) fail(GetLastError(), log);
        if (!accounting.activeProcesses) break;
        if (++attempts >= 20 && !cleanupRequested) {
            if (!TerminateJobObject(job, ERROR_PROCESS_ABORTED)) fail(GetLastError(), log);
            cleanupRequested = 1;
            if (!exitCode) exitCode = ERROR_PROCESS_ABORTED;
        }
        Sleep(100);
    }
    CloseHandle(job);
    CloseHandle(log);
    ExitProcess(exitCode);
}
