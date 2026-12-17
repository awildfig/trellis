; Currents Desk setup for Windows (Inno Setup 6).
; Built by .github/workflows/package.yml:
;   iscc /DVersion=1.0.0 /DSource=path\to\unpacked\windows\archive /DOutDir=dist currents-desk.iss
;
; Installs for the current user only (no administrator rights), runs the same
; install.ps1 as the one-line install, adds Start menu and desktop shortcuts that
; open the desk, and an entry in Settings > Apps that removes it (keeping data).

#ifndef Version
  #define Version "0.0.0"
#endif

[Setup]
AppId={{6F1C2E7A-8B4D-4E0A-9C3B-2D5A7E1F0C11}
AppName=Currents Desk
AppVersion={#Version}
AppVerName=Currents Desk {#Version}
AppPublisher=Currents Desk contributors
AppPublisherURL=https://github.com/awildfig/trellis
AppSupportURL=https://github.com/awildfig/trellis/issues
DefaultDirName={localappdata}\currents-desk\setup
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutDir}
OutputBaseFilename=CurrentsDesk-Setup-windows-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=Currents Desk
CloseApplications=no
#ifdef SignTool
SignTool={#SignTool}
#endif

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{userprograms}\Currents Desk"; Filename: "{localappdata}\currents-desk\bin\currents-desk.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\currents-desk"; Comment: "Open your trading desk"
Name: "{userdesktop}\Currents Desk"; Filename: "{localappdata}\currents-desk\bin\currents-desk.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\currents-desk"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Put a Currents Desk shortcut on the desktop"

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"" -NoOpen"; StatusMsg: "Setting up Currents Desk. The first time takes a minute..."; Flags: runhidden waituntilterminated
Filename: "{localappdata}\currents-desk\bin\currents-desk.cmd"; Parameters: "open"; Description: "Open Currents Desk now"; Flags: postinstall nowait skipifsilent runhidden

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"" -Uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveDesk"

[Messages]
FinishedLabel=Currents Desk is set up. It opens in your browser and starts by itself when you log in. Your settings and keys stay in %LOCALAPPDATA%\currents-desk\data, even if you remove it.
