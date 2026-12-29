# 桌面图标

Keiko 全端图标采用同源的**破冰一鳍（Horizon Fin）**极简设计：深海曜石黑底板中，一枚纯白虎鲸背鳍切开微光水平地平线并映出克制的冰川青水下倒影；菜单栏与系统托盘使用同源单色矢量轮廓（背鳍 + 地平线）。

原图、各尺寸 PNG 和系统使用的多尺寸容器分别保存。下表尺寸均指正方形图像的边长。

| 路径 | 用途 | 尺寸 |
| --- | --- | --- |
| `source/app-icon.png` | 满铺深海曜石黑破冰一鳍应用主图 | 1024 px |
| `source/tray-icon.png` | 透明底黑色同源破冰一鳍单色主图 | 1024 px |
| `macos/Keiko.icon/` | macOS 26+ Icon Composer 分层矢量/光影源包（Liquid Glass `Assets.car` 唯一源文件） | 1024 px |
| `macos/Assets.car` | macOS 26+ 预编译 Liquid Glass 应用图标资产目录（`CFBundleIconName=Keiko`，含浅色/深色/清晰/着色外观） | 多尺寸 |
| `macos/Keiko.iconset/icon_<宽>x<高>.png` | macOS 应用图普通屏 PNG | 16、32、128、256、512 px |
| `macos/Keiko.iconset/icon_<宽>x<高>@2x.png` | macOS 应用图 Retina PNG | 32、64、256、512、1024 px |
| `macos/Keiko.icns` | macOS 15 及以下兼容与回退使用的应用图标容器，包含完整 iconset | 16–1024 px，多尺寸 |
| `macos/TrayIcon.png`、`macos/TrayIcon@2x.png` | 菜单栏透明模板图，逻辑尺寸均为 18 pt | 18、36 px |
| `windows/png/app-icon-<尺寸>.png` | Windows 圆角应用图逐尺寸 PNG | 16、20、24、32、40、48、64、128、256 px |
| `windows/png/tray-icon-black-<尺寸>.png` | 浅色任务栏的黑色托盘图逐尺寸 PNG | 16、20、24、28、32、40、48、64 px |
| `windows/png/tray-icon-white-<尺寸>.png` | 深色任务栏的白色托盘图逐尺寸 PNG | 16、20、24、28、32、40、48、64 px |
| `windows/Keiko.ico` | EXE、快捷方式与安装器实际使用的应用图标容器 | 与应用图 PNG 尺寸相同 |
| `windows/TrayIcon.ico`、`windows/TrayIconLight.ico` | Windows 浅色 / 深色任务栏托盘图标容器 | 与对应托盘图 PNG 尺寸相同 |
| `dev/macos/DockIconDev.png` | 本地开发态（`pnpm dev:desktop`）macOS Dock 专属图标（琥珀橙底板 + `DEV` 标识） | 512 px |
| `dev/macos/TrayIconDev.png`、`dev/macos/TrayIconDev@2x.png` | 本地开发态 macOS 菜单栏琥珀橙图标（非模板图，逻辑尺寸 18 pt） | 18、36 px |
| `dev/windows/KeikoDev.ico` | 本地开发态 Windows 窗口与任务栏图标（琥珀橙底板，40 px 及以上含 `DEV` 标识） | 16–256 px，多尺寸 |
| `dev/windows/TrayIconDev.ico`、`dev/windows/TrayIconDevLight.ico` | 本地开发态 Windows 浅色 / 深色任务栏琥珀橙托盘图标容器 | 16–64 px，多尺寸 |

macOS 沿用标准 iconset 和 `@2x` 命名，例如 `icon_16x16@2x.png` 的物理尺寸为 32 × 32 px。Windows 独立 PNG 使用用途、前景色和物理像素边长命名，例如 `tray-icon-white-24.png` 为 24 × 24 px。ICNS / ICO 本身包含多个实际分辨率，并非仅在显示时缩放原图。

macOS 应用图标采用双轨兼容策略：macOS 26+ 通过 `Assets.car`（由 `Keiko.icon` 经 Xcode `actool --app-icon Keiko --minimum-deployment-target 13.0` 预编译，搭配 `Info.plist` 的 `CFBundleIconName=Keiko`）原生长出 Liquid Glass 光学边缘与多外观适配；macOS 15 及更早系统消费 `Keiko.icns`，严格遵循 Apple HIG 标准 Squircle 比例（824 px / 1024 px，避免被 macOS 26+ 二次缩小）与柔和底部投影。Windows 应用图使用圆角深海炭灰底板以适配深浅色任务栏与文件资源管理器；托盘图保留透明通道与安全边距，macOS 通过模板图自动适配菜单栏主题，Windows 根据系统深浅色切换黑白版本。

发行打包只消费 `macos/` 下的 `Assets.car`、`Keiko.icns` 和菜单栏 PNG，以及 `windows/` 下的 ICO，不包含 `dev/` 下的开发态图标，亦不要求构建机或 CI 运行时安装 Xcode 26 `actool` 或额外图片处理工具；`source/`、`Keiko.icon/`、`Keiko.iconset/` 和 `windows/png/` 用于保留主图/分层源文件及查看、复用各尺寸图像，`dev/` 仅用于本地开发态 `pnpm dev:desktop` 与正式版并行运行时的视觉区分。更新主图时须同步重新导出对应 PNG、`Keiko.icon` / `Assets.car`、`Keiko.icns` / `Keiko.ico` 及 `dev/` 变体。
