#ifndef AppVersion
  #error AppVersion is required
#endif
#ifndef TargetArch
  #error TargetArch is required
#endif
#ifndef SourceDir
  #error SourceDir is required
#endif
#ifndef OutputPath
  #error OutputPath is required
#endif

[Setup]
AppId={{FDF37536-70E8-4E8F-97A8-987CC3C88AA0}
AppName=Keiko
AppVersion={#AppVersion}
AppPublisher=Keiko
SetupIconFile=..\assets\windows\Keiko.ico
DefaultDirName={localappdata}\Programs\Keiko
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
OutputDir={#OutputPath}
OutputBaseFilename=Keiko-{#AppVersion}-win32-{#TargetArch}-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
AppMutex=Local\KeikoDesktopRunning
#ifdef SignCertificate
SignTool=keiko
SignedUninstaller=yes
#endif
#if TargetArch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
UninstallDisplayIcon={app}\releases\{#AppVersion}\Keiko.exe

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}\releases\{#AppVersion}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Keiko"; Filename: "{app}\releases\{#AppVersion}\Keiko.exe"
Name: "{userdesktop}\Keiko"; Filename: "{app}\releases\{#AppVersion}\Keiko.exe"; Tasks: desktopicon

[Tasks]
Name: desktopicon; Description: "创建桌面快捷方式"; Flags: unchecked

[Run]
Filename: "{app}\releases\{#AppVersion}\Keiko.exe"; Description: "打开 Keiko"; Flags: nowait postinstall skipifsilent

[Code]
// 先由用户退出桌面应用及 guardian；安装器不终止外部服务或按进程名批量回收。
function InitializeUninstall(): Boolean;
begin
  Result := not CheckForMutexes('Local\KeikoDesktopRunning');
  if not Result then MsgBox('请先退出 Keiko 并等待 Gateway 停机，再卸载应用。业务数据将保留。', mbInformation, MB_OK);
end;
