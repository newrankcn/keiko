# 桌面图标

原图、各尺寸 PNG 和系统使用的多尺寸容器分别保存。下表尺寸均指正方形图像的边长。

| 路径 | 用途 | 尺寸 |
| --- | --- | --- |
| `source/app-icon.png` | 用户提供的彩色应用原图，保留上传文件原始字节 | 1024 px |
| `source/tray-icon.png` | 用户提供的透明底黑色虎鲸原图，保留上传文件原始字节 | 1024 px |
| `macos/Keiko.iconset/icon_<宽>x<高>.png` | macOS 应用图普通屏 PNG | 16、32、128、256、512 px |
| `macos/Keiko.iconset/icon_<宽>x<高>@2x.png` | macOS 应用图 Retina PNG | 32、64、256、512、1024 px |
| `macos/Keiko.icns` | macOS 实际使用的应用图标容器，包含完整 iconset | 16–1024 px，多尺寸 |
| `macos/TrayIcon.png`、`macos/TrayIcon@2x.png` | 菜单栏透明模板图，逻辑尺寸均为 18 pt | 18、36 px |
| `windows/png/app-icon-<尺寸>.png` | Windows 应用图逐尺寸 PNG | 16、20、24、32、40、48、64、128、256 px |
| `windows/png/tray-icon-black-<尺寸>.png` | 浅色任务栏的黑色托盘图逐尺寸 PNG | 16、20、24、28、32、40、48、64 px |
| `windows/png/tray-icon-white-<尺寸>.png` | 深色任务栏的白色托盘图逐尺寸 PNG | 16、20、24、28、32、40、48、64 px |
| `windows/Keiko.ico` | EXE、快捷方式与安装器实际使用的应用图标容器 | 与应用图 PNG 尺寸相同 |
| `windows/TrayIcon.ico`、`windows/TrayIconLight.ico` | 宿主内嵌的黑色 / 白色托盘图标容器 | 与对应托盘图 PNG 尺寸相同 |

macOS 沿用标准 iconset 和 `@2x` 命名，例如 `icon_16x16@2x.png` 的物理尺寸为 32 × 32 px。Windows 独立 PNG 使用用途、前景色和物理像素边长命名，例如 `tray-icon-white-24.png` 为 24 × 24 px。ICNS / ICO 本身包含多个实际分辨率，并非仅在显示时缩放原图。

macOS 应用图保留彩色插画，增加透明外边距与圆角；托盘图去除原图透明边缘的微弱噪点，裁切后居中并保留安全边距。AppKit 依据背景绘制模板图前景色，Windows 根据任务栏主题切换黑白版本。透明底原图预览时需置于浅色背景。

发行打包只消费 `macos/` 下的 ICNS 和菜单栏 PNG，以及 `windows/` 下的 ICO，不额外安装图片处理工具；`source/`、`Keiko.iconset/` 和 `windows/png/` 用于保留原图及查看、复用各尺寸图像。更新原图时须同步重新导出对应 PNG 和 ICNS / ICO，保持名称、尺寸、容器内容与透明通道一致。资源由桌面源码摘要追溯，macOS 在签名前复制到 Resources，Windows 托盘图随程序集内嵌并由宿主释放图标句柄。
