import AppKit
import Foundation
import Darwin

private typealias Object = [String: Any]
private enum HostError: Error { case message(String) }
private func message(_ error: Error) -> String {
    if case HostError.message(let value) = error { return value }
    return "本地桌面操作失败：\((error as NSError).code)"
}
private func json(_ data: Data) throws -> Object {
    guard let value = try JSONSerialization.jsonObject(with: data) as? Object else { throw HostError.message("桌面私有协议格式无效。") }
    return value
}
private func bytes(_ value: Object) throws -> Data {
    var result = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    result.append(10); return result
}
private func argument(_ name: String) -> String? {
    guard let index = CommandLine.arguments.firstIndex(of: name), index + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[index + 1]
}

/** 固定随附 Node/CLI 位置；不启动 shell，不从 PATH 选择另一版 Node。 */
private struct Package {
    let root: URL
    var node: URL { root.appendingPathComponent("service/runtime/bin/node") }
    var cli: URL { root.appendingPathComponent("service/app/dist/cli.js") }
    init() throws {
        guard let resources = Bundle.main.resourceURL else { throw HostError.message("应用资源目录缺失，请重新安装。") }
        root = resources
        guard FileManager.default.fileExists(atPath: root.appendingPathComponent("keiko-desktop.json").path) else {
            throw HostError.message("请从完整 Keiko.app 启动。")
        }
    }
    var bootstrapEnvironment: [String: String] {
        ProcessInfo.processInfo.environment.filter { key, _ in
            let upper = key.uppercased()
            return !["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "ELECTRON_RUN_AS_NODE"].contains(upper)
                && !upper.hasPrefix("DYLD_") && !upper.hasPrefix("LD_")
        }
    }
    /** helper 正文可含代理凭据或显式 Token；只在私有管道与内存中读取，不记录完整响应。 */
    func helper(_ arguments: [String]) throws -> Object {
        let process = Process(), output = Pipe(), errors = Pipe()
        process.executableURL = node; process.arguments = [cli.path] + arguments
        process.environment = bootstrapEnvironment; process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        process.standardInput = FileHandle.nullDevice; process.standardOutput = output; process.standardError = errors
        let drain = DispatchQueue(label: "keiko.helper.stderr")
        let drained = DispatchSemaphore(value: 0)
        var diagnostics = Data()
        drain.async { diagnostics = errors.fileHandleForReading.readDataToEndOfFile(); drained.signal() }
        do { try process.run() }
        catch {
            // 启动失败也关闭本端写句柄，让已启动的 stderr 读取器收口。
            try? output.fileHandleForWriting.close(); try? errors.fileHandleForWriting.close()
            drained.wait(); throw error
        }
        let timer = DispatchSource.makeTimerSource(queue: .global())
        timer.schedule(deadline: .now() + 60)
        timer.setEventHandler {
            if process.isRunning { process.terminate() }
            DispatchQueue.global().asyncAfter(deadline: .now() + 5) {
                if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            }
        }
        timer.resume()
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit(); timer.cancel(); drained.wait()
        guard data.count <= 2_097_152, process.terminationStatus == 0 else {
            let failure = try? json(diagnostics)
            let detail = (failure?["error"] as? Object)?["message"] as? String
            throw HostError.message(detail ?? "应用启动准备失败，请检查配置权限、随附资源或已有实例。")
        }
        return try json(data)
    }
    func context(dataRoot: String?, host: Int32? = nil, guardian: Int32? = nil) throws -> Object {
        var args = ["__desktop-context", "--json"]
        if let root = dataRoot { args += ["--data-root", root] }
        if let host = host, let guardian = guardian { args += ["--host-pid", String(host), "--guardian-pid", String(guardian)] }
        return try helper(args)
    }
}

/** 帧读取器仅接受有界 JSON 行；私有输出中的 Token 不进入任何诊断文本。 */
private final class Frames {
    private var buffer = Data()
    func consume(_ data: Data, receive: (Object) -> Void) throws {
        buffer.append(data)
        guard buffer.count <= 65_536 else { throw HostError.message("桌面私有协议帧超过限制。") }
        while let newline = buffer.firstIndex(of: 10) {
            let line = buffer.prefix(upTo: newline)
            buffer.removeSubrange(...newline)
            receive(try json(Data(line)))
        }
    }
}

/** 使用 posix_spawn 在执行 Node 前创建独立进程组，关闭所有非显式标准句柄。 */
private func spawnGateway(_ context: Object) throws -> (pid_t, FileHandle, FileHandle) {
    guard let node = context["node"] as? String, let cli = context["cli"] as? String,
          let environment = context["environment"] as? [String: String] else { throw HostError.message("启动上下文不完整。") }
    var input: [Int32] = [0, 0], output: [Int32] = [0, 0]
    guard pipe(&input) == 0 else { throw HostError.message("无法创建 Gateway 私有管道。") }
    guard pipe(&output) == 0 else { close(input[0]); close(input[1]); throw HostError.message("无法创建 Gateway 私有管道。") }
    for fd in input + output { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }
    var actions: posix_spawn_file_actions_t? = nil, attributes: posix_spawnattr_t? = nil
    posix_spawn_file_actions_init(&actions); posix_spawnattr_init(&attributes)
    defer { posix_spawn_file_actions_destroy(&actions); posix_spawnattr_destroy(&attributes) }
    posix_spawn_file_actions_adddup2(&actions, input[0], STDIN_FILENO)
    posix_spawn_file_actions_adddup2(&actions, output[1], STDOUT_FILENO)
    posix_spawn_file_actions_adddup2(&actions, STDERR_FILENO, STDERR_FILENO)
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT))
    posix_spawnattr_setpgroup(&attributes, 0)
    let rawArgv: [String] = [node, cli, "__desktop-gateway"]
    let argv: [UnsafeMutablePointer<CChar>?] = rawArgv.map { strdup($0) } + [nil]
    let envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { argv.forEach { free($0) }; envp.forEach { free($0) } }
    var pid: pid_t = 0
    let result = argv.withUnsafeBufferPointer { args in envp.withUnsafeBufferPointer { env in
        posix_spawn(&pid, node, &actions, &attributes, UnsafeMutablePointer(mutating: args.baseAddress!), UnsafeMutablePointer(mutating: env.baseAddress!))
    } }
    close(input[0]); close(output[1])
    guard result == 0 else { close(input[1]); close(output[0]); throw HostError.message("无法启动 Gateway，系统错误 \(result)。") }
    return (pid, FileHandle(fileDescriptor: input[1], closeOnDealloc: true), FileHandle(fileDescriptor: output[0], closeOnDealloc: true))
}

/**
 * 独立 guardian 持有数据根对应 lease 与 Gateway 进程组；宿主失联先请求停机，宽限期后才回收。
 * 正常退出不设置强杀计时器，停机失败由宿主显示并允许显式重试。
 */
private func guardianMain() -> Int32 {
    let queue = DispatchQueue(label: "keiko.guardian"), gatewayFrames = Frames(), hostFrames = Frames()
    var gatewayPID: pid_t = 0, input: FileHandle?, output: FileHandle?, launchID = ""
    var stopped = false, hostLost = false, cancelRequested = false, rootExited = false, outputEnded = false, forced = false, closing = false
    var gatewayCode: Int32? = nil
    var lease: Int32 = -1
    var probe: DispatchSourceTimer?
    func send(_ event: Object) {
        guard !hostLost, let data = try? bytes(event) else { return }
        try? FileHandle.standardOutput.write(contentsOf: data)
    }
    func fail(_ stage: String, _ value: String) { send(["version": 1, "type": "failure", "stage": stage, "code": "DESKTOP_GUARDIAN_FAILED", "message": value]) }
    func requestStop() {
        cancelRequested = true
        guard let input = input else { return }
        let command: Object = ["version": 1, "type": "stop", "launchId": launchID, "requestId": UUID().uuidString]
        if let data = try? bytes(command) { try? input.write(contentsOf: data) }
    }
    func disconnected() {
        if hostLost { return }; hostLost = true; requestStop()
        queue.asyncAfter(deadline: .now() + 30) {
            if gatewayPID > 0 && kill(-gatewayPID, 0) == 0 { forced = true; kill(-gatewayPID, SIGTERM) }
        }
        queue.asyncAfter(deadline: .now() + 35) {
            if gatewayPID > 0 && kill(-gatewayPID, 0) == 0 { forced = true; kill(-gatewayPID, SIGKILL) }
        }
    }
    // 在任何耗时资源预检前接收取消；所有启动/停机决策串行到同一队列。
    FileHandle.standardInput.readabilityHandler = { handle in
        let data = handle.availableData
        queue.async {
            if data.isEmpty { handle.readabilityHandler = nil; disconnected(); return }
            do { try hostFrames.consume(data) { event in
                guard event["version"] as? Int == 1, ["stop", "credential"].contains(event["type"] as? String ?? "") else { disconnected(); return }
                if event["type"] as? String == "stop" { requestStop(); return }
                var command = event; command["launchId"] = launchID
                if let data = try? bytes(command) { try? input?.write(contentsOf: data) }
            } } catch { disconnected() }
        }
    }
    do {
        guard let hostText = argument("--host-pid"), let hostPID = Int32(hostText), getppid() == hostPID else {
            throw HostError.message("guardian 必须由本次桌面宿主启动。")
        }
        let package = try Package()
        let context = try package.context(dataRoot: argument("--data-root"), host: hostPID, guardian: getpid())
        guard let expectedContext = argument("--context-sha256"), context["contextSha256"] as? String == expectedContext else {
            throw HostError.message("启动配置或 GUI 环境已变化，请退出并重新打开应用。")
        }
        guard let root = context["dataRoot"] as? String, let directory = context["stateDirectory"] as? String,
              let name = context["leaseName"] as? String, let owner = context["owner"] as? Object,
              let id = owner["launchId"] as? String, context["existing"] == nil else { throw HostError.message("数据根已有服务或启动上下文无效，请重新检查。") }
        launchID = id
        let state = URL(fileURLWithPath: directory).appendingPathComponent("desktop-leases")
        try FileManager.default.createDirectory(at: state, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var info = stat()
        guard lstat(state.path, &info) == 0, info.st_uid == getuid(), info.st_mode & 0o077 == 0, info.st_mode & S_IFMT == S_IFDIR else {
            throw HostError.message("桌面 lease 目录必须由当前用户私有持有。")
        }
        lease = open(state.appendingPathComponent(name + ".lock").path, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lease >= 0 else { throw HostError.message("无法打开桌面 lease。") }
        guard flock(lease, LOCK_EX | LOCK_NB) == 0 else {
            send(["version": 1, "type": "lease-busy", "message": "同目录桌面实例仍在运行或回收中。"])
            close(lease); return 2
        }
        guard chdir((context["cwd"] as? String ?? NSHomeDirectory())) == 0 else { throw HostError.message("无法设置稳定启动目录。") }
        let started = try queue.sync { () throws -> Bool in
            if cancelRequested || hostLost { return false }
            let child = try spawnGateway(context)
            gatewayPID = child.0; input = child.1; output = child.2
            let start: Object = ["version": 1, "type": "start", "owner": owner, "dataRoot": root]
            try input!.write(contentsOf: bytes(start))
            return true
        }
        if !started {
            send(["version": 1, "type": "tree-exited", "launchId": launchID, "graceful": true, "exitCode": 0])
            flock(lease, LOCK_UN); close(lease); return 0
        }
        output!.readabilityHandler = { handle in
            let data = handle.availableData
            queue.async {
                if data.isEmpty { outputEnded = true; handle.readabilityHandler = nil; if !rootExited { requestStop() }; return }
                do { try gatewayFrames.consume(data) { event in
                    guard event["version"] as? Int == 1 else { fail("starting", "Gateway 控制协议不兼容。"); requestStop(); return }
                    let type = event["type"] as? String
                    if type == "ready" {
                        guard event["launchId"] as? String == launchID, let gateway = event["gateway"] as? Object,
                              let identity = event["process"] as? Object, identity["pid"] as? Int32 == gatewayPID,
                              gateway["dataRoot"] as? String == root, gateway["state"] as? String == "ready",
                              gateway["version"] as? String == (context["bundle"] as? Object)?["serviceVersion"] as? String,
                              let addressText = event["url"] as? String, let address = URLComponents(string: addressText),
                              address.scheme == "http", ["localhost", "127.0.0.1", "::1", "[::1]"].contains(address.host ?? ""),
                              address.port == gateway["port"] as? Int, address.user == nil, address.password == nil,
                              // 控制台路径必须与已核验 Gateway 的实际挂载路径一致。
                              address.query == nil, address.fragment == nil,
                              (address.path.isEmpty ? "/" : address.path) == (gateway["basePath"] as? String ?? "/"),
                              let actual = try? package.helper(["__desktop-process", String(gatewayPID)]),
                              actual["fingerprint"] as? String == identity["fingerprint"] as? String else {
                            fail("starting", "Gateway 就绪身份不匹配。"); requestStop(); return
                        }
                    }
                    if type == "stopped" { stopped = true }
                    send(event)
                } } catch { fail("starting", message(error)); requestStop() }
            }
        }
        DispatchQueue.global().async {
            var status: Int32 = 0
            while waitpid(gatewayPID, &status, 0) == -1 && errno == EINTR {}
            queue.async {
                rootExited = true
                gatewayCode = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
                if kill(-gatewayPID, 0) == 0 {
                    forced = true; kill(-gatewayPID, SIGTERM)
                    queue.asyncAfter(deadline: .now() + 10) { if kill(-gatewayPID, 0) == 0 { kill(-gatewayPID, SIGKILL) } }
                }
            }
        }
        probe = DispatchSource.makeTimerSource(queue: queue)
        probe!.schedule(deadline: .now() + .milliseconds(200), repeating: .milliseconds(200))
        probe!.setEventHandler {
            guard rootExited, outputEnded, kill(-gatewayPID, 0) == -1, errno == ESRCH, !closing else { return }
            closing = true
            if !stopped { fail("starting", "Gateway 异常退出，退出码 \(gatewayCode ?? -1)。") }
            var graceful = stopped && !forced && gatewayCode == 0
            if !hostLost {
                do {
                    let ownerText = String(decoding: try bytes(owner), as: UTF8.self)
                    _ = try package.helper(["__desktop-stopped", root, ownerText, graceful ? "true" : "false", gatewayCode.map(String.init) ?? "null", "--json"])
                } catch { graceful = false; fail("stopping", "所属进程树已退出，但退出交接记录未完成；保留应用供诊断，不能自动更新。") }
            }
            send(["version": 1, "type": "tree-exited", "launchId": launchID, "graceful": graceful, "exitCode": gatewayCode ?? -1])
            if lease >= 0 { flock(lease, LOCK_UN); close(lease) }
            exit(graceful ? 0 : 1)
        }
        probe!.resume()
        dispatchMain()
    } catch {
        fail("starting", message(error))
        if gatewayPID > 0 {
            // 异常路径同样持有 lease 直到整组退出，不能只请求终止就允许新宿主启动。
            kill(-gatewayPID, SIGTERM)
            let deadline = Date().addingTimeInterval(30)
            var status: Int32 = 0
            while true {
                _ = waitpid(gatewayPID, &status, WNOHANG)
                if kill(-gatewayPID, 0) == -1 && errno == ESRCH { break }
                if Date() > deadline { kill(-gatewayPID, SIGKILL) }
                usleep(100_000)
            }
        }
        if lease >= 0 { close(lease) }
        return 1
    }
}

/** 菜单栏宿主只拥有自己的 guardian；连接外部实例时退出仅结束 UI。 */
private final class Application: NSObject, NSApplicationDelegate {
    private var item: NSStatusItem!
    private let menu = NSMenu(), frames = Frames()
    private var package: Package?, context: Object?, guardian: Process?, input: Pipe?
    private var url: URL?, quitting = false, owned = false, treeExited = true, failed = false
    private var activeLaunchID: String?, updating = false
    private var preparing = false, pendingHelpers = 0
    private var consoleGateway: Object?, consoleProcess: Object?, openingConsole = false
    private var tokenRequests = Set<String>()
    private var openObserver: NSObjectProtocol?

    func applicationDidFinishLaunching(_ notification: Notification) {
        signal(SIGPIPE, SIG_IGN)
        NSApp.setActivationPolicy(.accessory)
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        // 模板图只使用透明度，交由系统适配菜单栏主题；资源缺失时保留文字入口。
        if let image = NSImage(named: NSImage.Name("TrayIcon")) {
            image.isTemplate = true
            image.size = NSSize(width: 18, height: 18)
            item.button?.image = image
            item.button?.imagePosition = .imageOnly
        } else { item.button?.title = "Keiko" }
        item.button?.toolTip = "Keiko"
        item.button?.setAccessibilityLabel("Keiko")
        item.menu = menu
        rebuild("正在准备…")
        prepare()
    }
    private func rebuild(_ state: String) {
        menu.removeAllItems()
        let title = menu.addItem(withTitle: state, action: nil, keyEquivalent: ""); title.isEnabled = false
        if let root = context?["dataRoot"] as? String { let row = menu.addItem(withTitle: root, action: nil, keyEquivalent: ""); row.isEnabled = false }
        for (label, selector) in [("打开控制台", #selector(openConsole)), ("复制连接凭据", #selector(copyCredential)),
                                  ("打开诊断目录", #selector(openDiagnostics)), ("重试启动", #selector(retry)), ("退出 Keiko", #selector(quit))] {
            let entry = menu.addItem(withTitle: label, action: selector, keyEquivalent: ""); entry.target = self
            if selector == #selector(retry) { entry.isEnabled = treeExited && failed && !quitting }
            if selector == #selector(openConsole) || selector == #selector(copyCredential) { entry.isEnabled = url != nil && !quitting }
        }
    }
    private func alert(_ text: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert(); alert.messageText = "Keiko"; alert.informativeText = text; alert.runModal()
    }
    private func prepare() {
        guard !preparing && !quitting else { return }
        preparing = true; pendingHelpers += 1
        DispatchQueue.global().async {
            do {
                let package = try Package(), context = try Package().context(dataRoot: argument("--data-root"))
                DispatchQueue.main.async {
                    self.preparing = false
                    guard self.helperFinished() else { return }
                    if let previous = self.context?["contextSha256"] as? String, previous != context["contextSha256"] as? String {
                        self.failed = true; self.rebuild("配置已变化，须重新打开"); self.alert("启动配置或环境已变化，请退出并重新打开应用。"); return
                    }
                    self.package = package; self.context = context; self.begin()
                }
            } catch { DispatchQueue.main.async {
                self.preparing = false
                guard self.helperFinished() else { return }
                self.failed = true; self.rebuild("启动失败"); self.alert(message(error))
            } }
        }
    }
    /** UI 退出须等 helper 实际结束；退出意图存在时不再消费结果、打开浏览器或拉起 guardian。 */
    private func helperFinished() -> Bool {
        pendingHelpers -= 1
        if quitting {
            if pendingHelpers == 0 && (!owned || treeExited) { NSApp.reply(toApplicationShouldTerminate: true) }
            return false
        }
        return true
    }
    private func begin() {
        guard !quitting, let context = context, let root = context["dataRoot"] as? String, let name = context["leaseName"] as? String else { return }
        if let existing = context["existing"] as? Object {
            if let gateway = existing["gateway"] as? Object, gateway["runtimeMode"] as? String == "desktop" {
                pendingHelpers += 1
                DispatchQueue.global().async {
                    let owner = gateway["desktopOwner"] as? Object, host = owner?["host"] as? Object
                    let pid = host?["pid"] as? Int
                    let actual = pid == nil ? nil : try? self.package!.helper(["__desktop-process", String(pid!)])
                    DispatchQueue.main.async {
                        guard self.helperFinished() else { return }
                        if actual?["fingerprint"] as? String == host?["fingerprint"] as? String, actual != nil {
                            DistributedNotificationCenter.default().postNotificationName(Notification.Name("Keiko.open." + name), object: nil, userInfo: nil, deliverImmediately: true)
                        } else { self.alert("桌面实例仍在回收中或归属无法确认，请稍后重试。") }
                        NSApp.terminate(nil)
                    }
                }
                return
            }
            let ask = NSAlert(); ask.messageText = "该目录已有 Gateway"
            ask.informativeText = "连接已有服务，退出应用不会停止该服务。数据根：\(root)"
            ask.addButton(withTitle: "连接"); ask.addButton(withTitle: "取消")
            guard ask.runModal() == .alertFirstButtonReturn else { NSApp.terminate(nil); return }
            url = URL(string: existing["url"] as? String ?? ""); owned = false
            consoleGateway = existing["gateway"] as? Object; consoleProcess = existing["process"] as? Object
            rebuild("连接已有服务"); openConsole(); return
        }
        openObserver = DistributedNotificationCenter.default().addObserver(forName: Notification.Name("Keiko.open." + name), object: nil, queue: .main) { [weak self] _ in self?.openConsole() }
        let process = Process(), incoming = Pipe(), outgoing = Pipe()
        process.executableURL = Bundle.main.executableURL
        process.arguments = ["--guardian", "--host-pid", String(getpid()), "--data-root", root, "--context-sha256", context["contextSha256"] as! String]
        process.environment = package?.bootstrapEnvironment; process.currentDirectoryURL = FileManager.default.homeDirectoryForCurrentUser
        process.standardInput = incoming; process.standardOutput = outgoing; process.standardError = FileHandle.nullDevice
        input = incoming; guardian = process; owned = true; treeExited = false
        outgoing.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                if data.isEmpty { handle.readabilityHandler = nil; return }
                do { try self.frames.consume(data) { self.receive($0) } }
                catch { self.url = nil; self.failed = true; self.rebuild("控制通道异常"); self.alert(message(error)) }
            }
        }
        process.terminationHandler = { _ in DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            if self.guardian !== process || self.treeExited { return }
            self.url = nil; self.failed = true; self.rebuild("监管进程异常退出")
            self.alert("guardian 异常退出；所属进程树尚未确认收口，禁止重试启动。请检查诊断。")
        } }
        do { try process.run(); rebuild("正在启动 Gateway…") }
        catch { treeExited = true; failed = true; rebuild("启动失败"); alert(message(error)) }
    }
    private func receive(_ event: Object) {
        switch event["type"] as? String {
        case "ready":
            guard !quitting else { send("stop"); return }
            activeLaunchID = event["launchId"] as? String
            consoleGateway = event["gateway"] as? Object; consoleProcess = event["process"] as? Object
            url = URL(string: event["url"] as? String ?? ""); failed = false; rebuild("正在运行"); openConsole()
        case "update-exit":
            guard owned, !treeExited, let id = event["launchId"] as? String, id == activeLaunchID,
                  let operation = event["operationId"] as? String, UUID(uuidString: operation) != nil else { return }
            updating = true; NSApp.terminate(nil)
        case "credential":
            guard let id = event["requestId"] as? String, tokenRequests.remove(id) != nil, !quitting,
                  let token = event["token"] as? String else { return }
            NSPasteboard.general.clearContents(); NSPasteboard.general.setString(token, forType: .string)
        case "failure":
            if event["stage"] as? String == "credential" { alert(event["message"] as? String ?? "凭据不可用。"); return }
            if quitting { NSApp.reply(toApplicationShouldTerminate: false) }
            failed = true; url = nil; quitting = false
            rebuild("运行或停机失败"); alert(event["message"] as? String ?? "操作失败，请检查诊断。可再次选择退出重试停机。")
        case "lease-busy":
            treeExited = true
            if let name = context?["leaseName"] as? String { DistributedNotificationCenter.default().postNotificationName(Notification.Name("Keiko.open." + name), object: nil, userInfo: nil, deliverImmediately: true) }
            alert("同目录桌面实例仍在运行或回收中，已请求现有应用打开控制台。")
            NSApp.terminate(nil)
        case "tree-exited":
            treeExited = true; url = nil
            if event["graceful"] as? Bool != true { alert("Gateway 已回收，但本次不是正常停机；请检查退出诊断和未完成任务。") }
            if quitting {
                if pendingHelpers == 0 { NSApp.reply(toApplicationShouldTerminate: true); NSApp.terminate(nil) }
            }
            else { failed = true; rebuild("Gateway 已退出，可重试启动") }
        default: break
        }
    }
    /// 每次打开都向原实例取得单次授权；核对启动身份后才交给浏览器，退出时丢弃迟到结果。
    @objc private func openConsole() {
        guard !quitting, !openingConsole, let expectedURL = url, let helper = package,
              let root = context?["dataRoot"] as? String, let expected = consoleGateway, let identity = consoleProcess,
              let instanceID = expected["instanceId"] as? String, let pid = expected["pid"] as? Int,
              let startedAt = expected["startedAt"] as? String, let fingerprint = identity["fingerprint"] as? String else { return }
        let launchID = activeLaunchID
        openingConsole = true; pendingHelpers += 1
        DispatchQueue.global().async {
            do {
                let value = try helper.helper(["__desktop-console", "--data-root", root, "--json"])
                guard value["instanceId"] as? String == instanceID, value["pid"] as? Int == pid,
                      value["startedAt"] as? String == startedAt, value["processFingerprint"] as? String == fingerprint,
                      let address = URL(string: value["url"] as? String ?? ""),
                      var parts = URLComponents(url: address, resolvingAgainstBaseURL: false),
                      var original = URLComponents(url: expectedURL, resolvingAgainstBaseURL: false),
                      parts.fragment?.range(of: "^keiko_pair=[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil else {
                    throw HostError.message("自动连接授权与原实例不匹配。")
                }
                parts.fragment = nil
                if parts.path == "/" { parts.path = "" }; if original.path == "/" { original.path = "" }
                guard parts.url == original.url else { throw HostError.message("自动连接地址已变化。") }
                DispatchQueue.main.async {
                    self.openingConsole = false
                    guard self.helperFinished(), self.url == expectedURL, self.activeLaunchID == launchID else { return }
                    NSWorkspace.shared.open(address)
                }
            } catch { DispatchQueue.main.async {
                self.openingConsole = false
                guard self.helperFinished(), self.url == expectedURL, self.activeLaunchID == launchID else { return }
                NSWorkspace.shared.open(expectedURL)
                self.alert("自动连接暂不可用，已打开控制台；可重试或使用“复制连接凭据”手动连接。")
            } }
        }
    }
    @objc private func openDiagnostics() {
        if let root = context?["dataRoot"] as? String { NSWorkspace.shared.open(URL(fileURLWithPath: root).appendingPathComponent("logs")) }
    }
    @objc private func retry() { guard treeExited && failed else { return }; failed = false; url = nil; prepare() }
    /// 外部凭据须属于原连接的同一次启动；持久实例 ID 相同不能代替进程身份核验。
    @objc private func copyCredential() {
        guard !quitting else { return }
        if owned { let id = UUID().uuidString; tokenRequests.insert(id); send("credential", id: id); return }
        guard let root = context?["dataRoot"] as? String, let existing = context?["existing"] as? Object,
              let expected = existing["gateway"] as? Object, let identity = existing["process"] as? Object,
              let instanceID = expected["instanceId"] as? String, let pid = expected["pid"] as? Int,
              let startedAt = expected["startedAt"] as? String, let fingerprint = identity["fingerprint"] as? String else { return }
        pendingHelpers += 1
        DispatchQueue.global().async {
            do {
                let value = try self.package!.helper(["__desktop-external-credential", "--data-root", root, "--json"])
                guard value["instanceId"] as? String == instanceID, value["pid"] as? Int == pid,
                      value["startedAt"] as? String == startedAt, value["processFingerprint"] as? String == fingerprint,
                      let token = value["token"] as? String else { throw HostError.message("外部实例已变化，请重新连接。") }
                DispatchQueue.main.async {
                    guard self.helperFinished() else { return }
                    NSPasteboard.general.clearContents(); NSPasteboard.general.setString(token, forType: .string)
                }
            } catch { DispatchQueue.main.async { if self.helperFinished() { self.alert(message(error)) } } }
        }
    }
    private func send(_ type: String, id: String = UUID().uuidString) {
        guard let pipe = input, let data = try? bytes(["version": 1, "type": type, "requestId": id]) else { return }
        do { try pipe.fileHandleForWriting.write(contentsOf: data) } catch { alert("控制通道不可用，所属进程树尚未确认退出。") }
    }
    @objc private func quit() { NSApp.terminate(nil) }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true; url = nil
        if !owned || treeExited {
            if pendingHelpers == 0 { return .terminateNow }
            rebuild("正在等待启动检查结束…"); return .terminateLater
        }
        rebuild(updating ? "正在为更新停止 Gateway…" : "正在停止 Gateway…"); send("stop")
        return .terminateLater
    }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { openConsole(); return true }
}

signal(SIGPIPE, SIG_IGN)
if CommandLine.arguments.contains("--guardian") { exit(guardianMain()) }
let application = NSApplication.shared
private let delegate = Application()
application.delegate = delegate
application.run()
