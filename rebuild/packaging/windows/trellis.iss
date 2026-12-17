; Trellis setup for Windows (Inno Setup 6).
; Built by .github/workflows/package.yml:
;   iscc /DVersion=1.0.0 /DSource=path\to\unpacked\windows\archive /DOutDir=dist trellis.iss
;
; Installs for the current user only (no administrator rights), runs the same
; install.ps1 as the one-line install, adds Start menu and desktop shortcuts that
; open the desk, and an entry in Settings > Apps that removes it (keeping data).

#ifndef Version
  #define Version "0.0.0"
#endif

[Setup]
AppId={{6F1C2E7A-8B4D-4E0A-9C3B-2D5A7E1F0C11}
AppName=Trellis
AppVersion={#Version}
AppVerName=Trellis {#Version}
AppPublisher=Trellis contributors
AppPublisherURL=https://github.com/awildfig/trellis
AppSupportURL=https://github.com/awildfig/trellis/issues
DefaultDirName={localappdata}\trellis\setup
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir={#OutDir}
OutputBaseFilename=Trellis-Setup-windows-x64
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=Trellis
CloseApplications=no
#ifdef SignTool
SignTool={#SignTool}
#endif

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{userprograms}\Trellis"; Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\trellis"; Comment: "Open your trading desk"
Name: "{userdesktop}\Trellis"; Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\trellis"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Put a Trellis shortcut on the desktop"

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"" -NoOpen"; StatusMsg: "Setting up Trellis. The first time takes a minute..."; Flags: runhidden waituntilterminated
Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; Description: "Open Trellis now"; Flags: postinstall nowait skipifsilent runhidden

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"" -Uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveDesk"

[Messages]
FinishedLabel=Trellis is set up. It opens in your browser and starts by itself when you log in. Your settings and keys stay in %LOCALAPPDATA%\trellis\data, even if you remove it.
