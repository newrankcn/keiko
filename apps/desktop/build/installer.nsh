# Keiko Windows NSIS 自定义安装钩子：
# Windows 桌面安装包将随附服务包以单个未压缩 resources\service.tar 形式嵌入外层 7z，
# 避免 Nsis7z::Extract -> CopyFiles 对数千小文件做二次拷贝与临时目录删除；
# 在文件落盘后于此宏中调用系统原生 tar.exe 一次性直接解压至 $INSTDIR\resources\service。
!macro customInstall
  ${If} ${FileExists} "$INSTDIR\resources\service.tar"
    Push $R0
    Push $0
    Push $1

    # 清理可能残留的旧版服务目录，确保无跨版本脏文件。
    RMDir /r "$INSTDIR\resources\service"
    CreateDirectory "$INSTDIR\resources\service"

    # 32 位 NSIS 运行于 64 位 Windows 时优先经 Sysnative 调用原生 64 位 tar.exe，必要时回退 $SYSDIR。
    StrCpy $R0 "$WINDIR\Sysnative\tar.exe"
    ${IfNot} ${FileExists} "$R0"
      StrCpy $R0 "$SYSDIR\tar.exe"
    ${EndIf}
    ${IfNot} ${FileExists} "$R0"
      RMDir /r "$INSTDIR\resources\service"
      Pop $1
      Pop $0
      Pop $R0
      MessageBox MB_OK|MB_ICONSTOP "Cannot find Windows tar.exe to extract Keiko service runtime." /SD IDOK
      Abort
    ${EndIf}

    DetailPrint "Extracting Keiko service runtime..."
    nsExec::ExecToStack '"$R0" -xf "$INSTDIR\resources\service.tar" -C "$INSTDIR\resources\service"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      RMDir /r "$INSTDIR\resources\service"
      MessageBox MB_OK|MB_ICONSTOP "Failed to extract Keiko service runtime (exit code $0).$\r$\n$1" /SD IDOK
      Pop $1
      Pop $0
      Pop $R0
      Abort
    ${EndIf}

    Delete "$INSTDIR\resources\service.tar"
    Pop $1
    Pop $0
    Pop $R0
  ${EndIf}
!macroend
