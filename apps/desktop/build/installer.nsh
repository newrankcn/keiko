# Keiko Windows NSIS 自定义安装钩子：
# Windows 桌面安装包将随附服务包以单个未压缩 resources\service.tar 形式嵌入外层 7z，
# 避免 Nsis7z::Extract -> CopyFiles 对数千小文件做二次拷贝与临时目录删除；
# 在文件落盘后于此宏中调用系统原生 tar.exe 一次性直接解压至 $INSTDIR\resources\service。

!ifndef BUILD_UNINSTALLER
Var KeikoUpdateMode
!define MUI_CUSTOMFUNCTION_ABORT KeikoOnAbort
!endif

!macro keikoUpdateResult RESULT
  Push $9
  ClearErrors
  FileOpen $9 "$EXEDIR\result.txt" w
  ${IfNot} ${Errors}
    FileWrite $9 "${RESULT}$\r$\n"
    FileClose $9
  ${EndIf}
  Pop $9
!macroend

!macro keikoUpdateRejected MESSAGE
  !insertmacro keikoUpdateResult "failed"
  MessageBox MB_OK|MB_ICONSTOP "${MESSAGE}$\r$\n安装包保存在：$EXEPATH"
  SetErrorLevel 2
  Quit
!macroend

!macro customHeader
  # 覆写模板的运行检查后，手动路径仍要保留原检查所需的定义。
  !include "getProcessInfo.nsh"
  Var pid

  !ifndef BUILD_UNINSTALLER
    Function .onInstSuccess
      ${If} $KeikoUpdateMode == "1"
        ClearErrors
        Exec '$\"$INSTDIR\${APP_EXECUTABLE_FILENAME}$\" --updated'
        ${If} ${Errors}
          !insertmacro keikoUpdateRejected "更新已安装，但无法重开 Keiko。请从原位置手动打开。"
        ${EndIf}
        !insertmacro keikoUpdateResult "ok"
      ${EndIf}
    FunctionEnd

    Function .onInstFailed
      ${If} $KeikoUpdateMode == "1"
        !insertmacro keikoUpdateResult "failed"
      ${EndIf}
    FunctionEnd

    Function KeikoOnAbort
      ${If} $KeikoUpdateMode == "1"
        !insertmacro keikoUpdateResult "failed"
      ${EndIf}
    FunctionEnd
  !endif
!macroend

!macro customInit
  StrCpy $KeikoUpdateMode "0"
  ${StdUtils.GetParameter} $0 "keiko-update-pid" ""
  ${If} $0 != ""
    StrCpy $KeikoUpdateMode "1"
    ReadRegStr $5 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ReadRegStr $6 HKCU "${UNINSTALL_REGISTRY_KEY}" UninstallString
    ${If} $installMode != "CurrentUser"
    ${OrIf} $5 == ""
    ${OrIf} $5 != $INSTDIR
    ${OrIf} $6 != '$\"$INSTDIR\${UNINSTALL_FILENAME}$\" /currentuser'
      !insertmacro keikoUpdateRejected "无法确认当前用户的原安装目录，未开始更新。"
    ${EndIf}

    # 绑定实际进程对象并校验其 exe 路径。不能用进程名、可复用 PID 或延时猜测旧进程已退出。
    System::Call 'kernel32::OpenProcess(i 0x101000, i 0, i r0) p .r1'
    ${If} $1 == 0
      !insertmacro keikoUpdateRejected "无法确认旧版 Keiko 进程，未开始更新。"
    ${EndIf}
    StrCpy $3 ${NSIS_MAX_STRLEN}
    System::Call 'kernel32::QueryFullProcessImageNameW(p r1, i 0, w .r2, *i r3) i .r4'
    GetFullPathName $3 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${If} $4 == 0
    ${OrIf} $2 != $3
      System::Call 'kernel32::CloseHandle(p r1)'
      !insertmacro keikoUpdateRejected "旧进程与原安装不匹配，未开始更新。"
    ${EndIf}

    ClearErrors
    FileOpen $2 "$EXEDIR\keiko-update-ready" w
    ${If} ${Errors}
      System::Call 'kernel32::CloseHandle(p r1)'
      !insertmacro keikoUpdateRejected "无法准备安装交接，未开始更新。"
    ${EndIf}
    FileClose $2
    StrCpy $3 0
    ${DoUntil} ${FileExists} "$EXEDIR\keiko-update-commit"
      IntOp $3 $3 + 1
      ${If} $3 >= 220
        System::Call 'kernel32::CloseHandle(p r1)'
        !insertmacro keikoUpdateRejected "Keiko 未确认安装交接，未开始更新。"
      ${EndIf}
      Sleep 100
    ${Loop}
    System::Call 'kernel32::WaitForSingleObject(p r1, i 30000) i .r4'
    System::Call 'kernel32::CloseHandle(p r1)'
    ${If} $4 != 0
      !insertmacro keikoUpdateRejected "旧版 Keiko 尚未退出，未开始更新。"
    ${EndIf}
  ${EndIf}
!macroend

!macro customInstallMode
  !ifndef BUILD_UNINSTALLER
    ${If} $KeikoUpdateMode == "1"
      StrCpy $isForceCurrentInstall "1"
    ${EndIf}
  !endif
!macroend

!macro keikoRequireAppStopped
  # 主进程已退出，给 Electron 同名子进程短暂收尾时间；不强行结束任何进程。
  StrCpy $R1 0
  ${Do}
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}
    Sleep 100
    IntOp $R1 $R1 + 1
  ${LoopWhile} $R1 < 50
  ${nsProcess::Unload}
  # 603 = 未发现进程；发现进程或查询失败都不覆盖。
  ${If} $R0 != 603
    !ifdef BUILD_UNINSTALLER
      MessageBox MB_OK|MB_ICONSTOP "Keiko 仍在运行或无法确认退出，请关闭后重试。" /SD IDOK
      SetErrorLevel 2
      Quit
    !else
      !insertmacro keikoUpdateRejected "Keiko 仍在运行或无法确认退出，未开始更新。"
    !endif
  ${EndIf}
!macroend

!macro customCheckAppRunning
  !ifdef BUILD_UNINSTALLER
    # 更新 NSIS 会调用旧的卸载程序；旧卸载程序也不得强杀进程。
    ${If} ${isUpdated}
  !else
    ${If} $KeikoUpdateMode == "1"
  !endif
      !insertmacro keikoRequireAppStopped
    ${Else}
      !insertmacro IS_POWERSHELL_AVAILABLE
      !insertmacro _CHECK_APP_RUNNING
    ${EndIf}
!macroend

!macro customFinishPage
  Function KeikoSkipUpdateFinishPage
    ${If} $KeikoUpdateMode == "1"
      Abort
    ${EndIf}
  FunctionEnd

  !ifndef HIDE_RUN_AFTER_FINISH
    Function KeikoRunAfterManualInstall
      StrCpy $1 ""
      ${If} ${isUpdated}
        StrCpy $1 "--updated"
      ${EndIf}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "KeikoRunAfterManualInstall"
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_PRE KeikoSkipUpdateFinishPage
  !insertmacro MUI_PAGE_FINISH
!macroend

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
      ${If} $KeikoUpdateMode == "1"
        !insertmacro keikoUpdateRejected "找不到 Windows 自带的 tar.exe，未能完成更新。"
      ${EndIf}
      MessageBox MB_OK|MB_ICONSTOP "Cannot find Windows tar.exe to extract Keiko service runtime." /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}

    DetailPrint "Extracting Keiko service runtime..."
    nsExec::ExecToStack '"$R0" -xf "$INSTDIR\resources\service.tar" -C "$INSTDIR\resources\service"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      RMDir /r "$INSTDIR\resources\service"
      ${If} $KeikoUpdateMode == "1"
        !insertmacro keikoUpdateRejected "随附服务解包失败（$0），请使用同版安装包修复。"
      ${EndIf}
      MessageBox MB_OK|MB_ICONSTOP "Failed to extract Keiko service runtime (exit code $0).$\r$\n$1" /SD IDOK
      Pop $1
      Pop $0
      Pop $R0
      SetErrorLevel 2
      Abort
    ${EndIf}

    Delete "$INSTDIR\resources\service.tar"
    Pop $1
    Pop $0
    Pop $R0
  ${ElseIf} $KeikoUpdateMode == "1"
    !insertmacro keikoUpdateRejected "更新包缺少随附服务，请使用同版安装包修复。"
  ${EndIf}
!macroend
