import Foundation
import CoreServices

// 登记固定应用路径供 Login Items 显示；元数据未变化时不强制更新，不启动应用或修改 launchd 状态。
guard CommandLine.arguments.count == 2 else {
    fputs("Usage: keiko-register <app-path>\n", stderr)
    exit(1)
}
let appURL = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let status = LSRegisterURL(appURL as CFURL, false)
if status != noErr {
    fputs("Keiko app registration failed: \(status)\n", stderr)
    exit(1)
}
