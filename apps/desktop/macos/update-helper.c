/* 仅供 Keiko 桌面主进程调用的一次性安装助手。旧进程明确提交并退出之前不写安装位置。 */
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int probe_swap(const char *stage) {
  struct statfs mount;
  if (statfs(stage, &mount) != 0 || (mount.f_flags & MNT_RDONLY) || !(mount.f_flags & MNT_LOCAL)) return 1;
  char a[PATH_MAX], b[PATH_MAX];
  int len_a = snprintf(a, sizeof(a), "%s/.swap-a-XXXXXX", stage);
  int len_b = snprintf(b, sizeof(b), "%s/.swap-b-XXXXXX", stage);
  if (len_a < 0 || len_b < 0 || (size_t)len_a >= sizeof(a) || (size_t)len_b >= sizeof(b)) return 1;
  if (!mkdtemp(a)) return 1;
  int result = 1;
  if (mkdtemp(b)) {
    result = renamex_np(a, b, RENAME_SWAP) == 0 ? 0 : 1;
    rmdir(b);
  }
  rmdir(a);
  return result;
}

static int still_directory(const char *path, const struct stat *original) {
  struct stat current;
  return lstat(path, &current) == 0 && S_ISDIR(current.st_mode) &&
    current.st_dev == original->st_dev && current.st_ino == original->st_ino;
}

/* 只写本次私有下载目录中的固定状态文件；不根据文件内容决定要启动的程序。 */
static void report(const char *directory, const char *result) {
  int dir = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (dir < 0) return;
  int file = openat(dir, "result.txt", O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (file >= 0) {
    (void)write(file, result, strlen(result));
    close(file);
  }
  close(dir);
}

static int run_command(const char *executable, char *const args[]) {
  pid_t child;
  if (posix_spawn(&child, executable, NULL, NULL, args, environ) != 0) return -1;
  int status = 0;
  while (waitpid(child, &status, 0) < 0) {
    if (errno != EINTR) return 1;
  }
  return WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 0 : 1;
}

static int reopen(char *bundle) {
  char *args[] = { "/usr/bin/open", bundle, NULL };
  return run_command(args[0], args);
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "probe") == 0) return probe_swap(argv[2]);
  if (argc != 5 || strcmp(argv[1], "install") != 0) return 1;
  char *bundle = argv[2], *candidate = argv[3], *result_dir = argv[4];
  struct stat old, next;
  if (lstat(bundle, &old) != 0 || !S_ISDIR(old.st_mode) || lstat(candidate, &next) != 0 ||
      !S_ISDIR(next.st_mode) || old.st_dev != next.st_dev || old.st_ino == next.st_ino) return 1;

  // 绑定父进程的内核退出事件，不用 PID 轮询，也不向该进程发送信号。
  pid_t parent = getppid();
  int queue = kqueue();
  struct kevent event;
  EV_SET(&event, parent, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, NULL);
  if (parent <= 1 || queue < 0 || kevent(queue, &event, 1, NULL, 0, NULL) < 0 || getppid() != parent) return 1;
  if (puts("ready") < 0 || fflush(stdout) != 0 || getchar() != '1') return 1;
  struct timespec deadline = { 30, 0 };
  int count = kevent(queue, NULL, 0, &event, 1, &deadline);
  close(queue);
  if (count != 1 || (event.flags & EV_ERROR) || !(event.fflags & NOTE_EXIT)) {
    report(result_dir, "failed\n");
    return 1;
  }

  if (!still_directory(bundle, &old) || !still_directory(candidate, &next)) {
    report(result_dir, "failed\n");
    return 1;
  }
  if (renamex_np(bundle, candidate, RENAME_SWAP) != 0) {
    report(result_dir, "failed\n");
    (void)reopen(bundle);
    return 1;
  }

  int result = reopen(bundle);
  // 只有连系统启动命令都没能创建进程时才可恢复；启动请求已发出则不假定新版本尚未开库。
  if (result < 0 && still_directory(bundle, &next) && still_directory(candidate, &old) &&
      renamex_np(bundle, candidate, RENAME_SWAP) == 0) (void)reopen(bundle);
  report(result_dir, result == 0 ? "ok\n" : "failed\n");
  if (result == 0) {
    // 直到系统接受重开请求才清理旧 bundle；参数不是通过 shell 展开。
    char *slash = strrchr(candidate, '/');
    if (slash && strcmp(slash, "/Keiko.app") == 0) {
      *slash = '\0';
      const char *name = strrchr(candidate, '/');
      if (name && strncmp(name, "/.keiko-update-", 15) == 0 && name[15]) {
        char *args[] = { "/bin/rm", "-rf", "--", candidate, NULL };
        (void)run_command(args[0], args);
      }
    }
  }
  return result == 0 ? 0 : 1;
}
