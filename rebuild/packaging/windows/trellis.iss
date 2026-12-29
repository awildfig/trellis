; Trellis setup for Windows (Inno Setup 6).
; Built by .github/workflows/package.yml:
;   iscc /DVersion=1.0.0 /DSource=path\to\unpacked\windows\archive /DOutDir=dist trellis.iss
;
; Installs for the current user only (no administrator rights), runs the same
; install.ps1 as the one-line install, adds Start menu and desktop shortcuts that
; open the desk, and an entry in Settings > Apps that removes it (keeping data).
; Run over an earlier copy, from this setup or from the zip, it updates it: the
; program is replaced; the data folder (settings, accounts, bots) and port stay.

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

[InstallDelete]
; Files an earlier version had and this one does not must not ride along.
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\ui"

[Files]
Source: "{#Source}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{userprograms}\Trellis"; Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\trellis"; Comment: "Open your trading desk"
Name: "{userdesktop}\Trellis"; Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; WorkingDir: "{localappdata}\trellis"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Put a Trellis shortcut on the desktop"

[Run]
Filename: "{localappdata}\trellis\bin\trellis.cmd"; Parameters: "open"; Description: "Open Trellis now"; Flags: postinstall nowait skipifsilent runhidden; Check: DeskReady

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"" -Uninstall"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveDesk"

[Messages]
FinishedLabel=Trellis is set up. It opens in your browser and starts by itself when you log in. Your settings and keys stay in %LOCALAPPDATA%\trellis\data, even if you remove it.

[Code]
var
  DeskFailed: Boolean;

function DeskReady: Boolean;
begin
  Result := not DeskFailed;
end;

{ Installs or updates the desk. It runs hidden, so what it refuses is shown here:
  Setup must never say "set up" over an update that did not happen. }
procedure InstallDesk;
var
  ReasonFile, Reason: String;
  Lines: TArrayOfString;
  Code, I: Integer;
begin
  WizardForm.StatusLabel.Caption := 'Setting up Trellis. The first time takes a minute...';
  ReasonFile := ExpandConstant('{tmp}\reason.txt');
  DeskFailed := not Exec('powershell.exe',
    '-NoProfile -ExecutionPolicy Bypass -File "' + ExpandConstant('{app}\install.ps1') + '" -NoOpen -ReasonFile "' + ReasonFile + '"',
    '', SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0);
  if not DeskFailed then Exit;
  Reason := '';
  if LoadStringsFromFile(ReasonFile, Lines) then
    for I := 0 to GetArrayLength(Lines) - 1 do Reason := Reason + Lines[I] + #13#10;
  if Reason = '' then Reason := 'The log is in ' + ExpandConstant('{localappdata}\trellis\logs') + '.';
  Log('Trellis was not set up: ' + Reason);
  SuppressibleMsgBox('Trellis was not set up or updated. Your settings and keys are untouched.' + #13#10#13#10 + Reason, mbError, MB_OK, IDOK);
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then InstallDesk;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if (CurPageID = wpFinished) and DeskFailed then begin
    WizardForm.FinishedHeadingLabel.Caption := 'Trellis was not set up';
    WizardForm.FinishedLabel.Caption := 'Nothing of yours was changed. Fix what the message said, then run this setup again.';
  end;
end;

function GetCustomSetupExitCode: Integer;
begin
  if DeskFailed then Result := 1 else Result := 0;
end;
