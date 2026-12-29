import { SANDBOX_OUTPUT_LIMITS } from '@keiko/protocol'

/**
 * 内嵌只读 Python 沙盒执行器源码。
 * 编译为普通 TS 字符串随包分发，运行时按只读文件写入 `<dataRoot>/runtime/sandbox/worker.py`
 * 并通过 `--ro-bind` 挂载到容器 `/keiko/worker.py`，无需在构建脚本中额外复制静态资源。
 *
 * 通信协议：
 * - FD 3：宿主 → 容器 换行分隔 JSON 请求帧 `{ gen, toolCallId, code, maxOutputBytes, outputFiles }`
 * - FD 4：容器 → 宿主 换行分隔 JSON 响应帧 `{ gen, toolCallId, status, stdout, stderr, isTruncated, outputs, outputLimitExceeded }`
 * - 与用户脚本的 stdout/stderr 完全分离，避免 `print()` 破坏协议帧。
 */
export const SANDBOX_PYTHON_WORKER_SOURCE = String.raw`import base64
import contextlib
import hashlib
import io
import json
import mimetypes
import os
import resource
import sys
import traceback

CONTROL_IN_FD = 3
CONTROL_OUT_FD = 4
MAX_DELIVERED_FILES = ${SANDBOX_OUTPUT_LIMITS.maxCount}
MAX_SINGLE_OUTPUT_BYTES = ${SANDBOX_OUTPUT_LIMITS.maxFileBytes}
MAX_TOTAL_OUTPUT_BYTES = ${SANDBOX_OUTPUT_LIMITS.maxTotalBytes}
OUTPUTS_ROOT = "/outputs"


class BoundedWriter(io.TextIOBase):
    def __init__(self, limit_bytes: int):
        self._limit = max(1024, int(limit_bytes))
        self._chunks = []
        self._bytes = 0
        self.truncated = False

    def write(self, text):
        if not isinstance(text, str):
            text = str(text)
        if not text:
            return 0
        raw = text.encode("utf-8", errors="replace")
        remaining = self._limit - self._bytes
        if remaining <= 0:
            self.truncated = True
            return len(text)
        if len(raw) <= remaining:
            self._chunks.append(text)
            self._bytes += len(raw)
        else:
            clipped = raw[:remaining].decode("utf-8", errors="ignore")
            self._chunks.append(clipped)
            self._bytes += len(clipped.encode("utf-8"))
            self.truncated = True
        return len(text)

    def flush(self):
        return None

    def getvalue(self) -> str:
        return "".join(self._chunks)


def apply_rlimits():
    def _set(kind, env_name):
        raw = os.environ.get(env_name)
        if not raw:
            return
        try:
            limit = int(raw)
            if limit <= 0:
                return
            soft, hard = resource.getrlimit(kind)
            effective_hard = limit if hard == resource.RLIM_INFINITY else min(hard, limit)
            effective_soft = min(effective_hard, limit)
            resource.setrlimit(kind, (effective_soft, effective_hard))
        except Exception:
            pass

    _set(resource.RLIMIT_AS, "KEIKO_RLIMIT_AS")
    _set(resource.RLIMIT_FSIZE, "KEIKO_RLIMIT_FSIZE")
    _set(resource.RLIMIT_NOFILE, "KEIKO_RLIMIT_NOFILE")


def snapshot_outputs():
    state = {}
    if not os.path.isdir(OUTPUTS_ROOT):
        return state
    for entry in os.scandir(OUTPUTS_ROOT):
        try:
            if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                continue
            st = entry.stat(follow_symlinks=False)
            state[entry.name] = (st.st_size, st.st_mtime_ns)
        except OSError:
            continue
    return state


def collect_outputs(before_state, declared_files):
    delivered = []
    seen = set()
    total_bytes = 0

    candidates = []
    if isinstance(declared_files, list) and len(declared_files) > 0:
        for item in declared_files:
            if isinstance(item, str) and item.strip():
                name = item.strip()
                if name.startswith("/outputs/"):
                    name = name[len("/outputs/"):]
                candidates.append(name)
    else:
        after_state = snapshot_outputs()
        for name, meta in sorted(after_state.items()):
            if before_state.get(name) != meta:
                candidates.append(name)

    for rel in candidates:
        if not rel or "/" in rel or "\\" in rel or rel in (".", "..") or rel in seen:
            continue
        seen.add(rel)
        full_path = os.path.join(OUTPUTS_ROOT, rel)
        try:
            if os.path.islink(full_path) or not os.path.isfile(full_path):
                continue
            st = os.lstat(full_path)
            # 超限时不返回半批结果；宿主统一报告本次交付限制。
            if len(delivered) >= MAX_DELIVERED_FILES or st.st_size > MAX_SINGLE_OUTPUT_BYTES or total_bytes + st.st_size > MAX_TOTAL_OUTPUT_BYTES:
                return None
            with open(full_path, "rb") as fh:
                data = fh.read(MAX_SINGLE_OUTPUT_BYTES + 1)
            if len(data) > MAX_SINGLE_OUTPUT_BYTES or total_bytes + len(data) > MAX_TOTAL_OUTPUT_BYTES:
                return None
            total_bytes += len(data)
            guessed_mime, _ = mimetypes.guess_type(rel)
            delivered.append({
                "fileName": rel,
                "mimeType": guessed_mime or "application/octet-stream",
                "byteSize": len(data),
                "sha256": hashlib.sha256(data).hexdigest(),
                "base64": base64.b64encode(data).decode("ascii"),
            })
        except OSError:
            continue

    return delivered


def main():
    apply_rlimits()
    namespace = {"__name__": "__main__"}
    ctrl_in = os.fdopen(CONTROL_IN_FD, "r", encoding="utf-8", buffering=1)
    ctrl_out = os.fdopen(CONTROL_OUT_FD, "w", encoding="utf-8", buffering=1)

    ctrl_out.write(json.dumps({"type": "ready"}) + "\n")
    ctrl_out.flush()

    for line in ctrl_in:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            break

        gen = req.get("gen", "")
        tool_call_id = req.get("toolCallId", "")
        code = req.get("code", "")
        max_output_bytes = int(req.get("maxOutputBytes") or 65536)
        declared_outputs = req.get("outputFiles")

        before_outputs = snapshot_outputs()
        stdout_buf = BoundedWriter(max_output_bytes)
        stderr_buf = BoundedWriter(max_output_bytes)
        status = "succeeded"

        try:
            compiled = compile(code, "<sandbox_python>", "exec")
            with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
                exec(compiled, namespace, namespace)
        except SystemExit as exc:
            exit_code = exc.code if isinstance(exc.code, int) else (0 if exc.code is None else 1)
            if exit_code != 0:
                status = "failed"
                stderr_buf.write(f"SystemExit({exit_code})\n")
        except BaseException:
            status = "failed"
            stderr_buf.write(traceback.format_exc())

        outputs = collect_outputs(before_outputs, declared_outputs) if status == "succeeded" else []
        resp = {
            "type": "result",
            "gen": gen,
            "toolCallId": tool_call_id,
            "status": status,
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "isTruncated": bool(stdout_buf.truncated or stderr_buf.truncated),
            "outputs": outputs or [],
            "outputLimitExceeded": outputs is None,
        }
        ctrl_out.write(json.dumps(resp, ensure_ascii=False) + "\n")
        ctrl_out.flush()


if __name__ == "__main__":
    main()
`
