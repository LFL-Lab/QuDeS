; Setup wizard of QuDeS (Inno Setup 6). Built by build_installer.ps1, which passes the defines below.
;
; Pages: welcome, license, install folder (default %LOCALAPPDATA%\Programs\QuDeS, no admin rights), shortcuts,
; progress, finish. After the files are copied it opens a console window that sets up the Python environment, the design
; tools and the web app (setup-env.ps1; first time several minutes, internet needed). Installing a newer setup over an
; older one upgrades in place: the code folders are replaced, the environments and config\site.json are kept, and the
; Apps & features entry stays one. Silent use: QuDeS-Setup-<version>.exe /VERYSILENT /DIR="D:\apps\QuDeS" [/NOENV=1].

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SafeVersion
  #define SafeVersion "0.0.0"
#endif
#ifndef NumericVersion
  #define NumericVersion "0.0.0.0"
#endif
#ifndef Root
  #define Root "..\.."
#endif
#ifndef Payload
  #define Payload "..\..\dist\payload\app"
#endif
#ifndef OutDir
  #define OutDir "..\..\dist"
#endif
#define AppName "QuDeS"
#define UninstallKey "Software\Microsoft\Windows\CurrentVersion\Uninstall"

[Setup]
AppId={{82DF715B-2094-4ED8-9C1A-194ED0D46288}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=QuDeS
DefaultDirName={localappdata}\Programs\QuDeS
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
UsePreviousAppDir=yes
PrivilegesRequired=lowest
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutDir}
OutputBaseFilename=QuDeS-Setup-{#SafeVersion}
SetupIconFile={#Root}\launcher\icons\qudes.ico
UninstallDisplayIcon={app}\launcher\icons\qudes.ico
UninstallDisplayName={#AppName}
LicenseFile={#Root}\LICENSE
VersionInfoVersion={#NumericVersion}
VersionInfoProductName={#AppName}
; the environments built after the copy (Python packages, design and mesh tools, web app) come on top of the files: 8 GiB is reserved here, and the install check asks for about 10 GB free
ExtraDiskSpaceRequired=8589934592
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "setup-env.ps1"; DestDir: "{app}\setup"; Flags: ignoreversion
Source: "compare-version.ps1"; Flags: dontcopy

[InstallDelete]
; An upgrade replaces the code folders (no stale files) but leaves .venv, tools, config\site.json - and what
; is yours: custom_components (your own and the Component Builder's) and user_data.
Type: filesandordirs; Name: "{app}\backend"
Type: filesandordirs; Name: "{app}\launcher"
; the Assistant's instructions and skills come with each version (Claude Code itself, tools\claude_code, is kept:
; setup-env.ps1 reinstalls it only when its lock file changed)
Type: filesandordirs; Name: "{app}\assistant"
; the built web app and the Knowledge docs; this also removes the web app's packages (node_modules) and public folder
; that versions before the built web app installed
Type: filesandordirs; Name: "{app}\frontend"
Type: filesandordirs; Name: "{app}\packaging"

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\.venv\Scripts\pythonw.exe"; Parameters: """{app}\launcher\launcher.py"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Start the {#AppName} (backend + web app) and open it in the browser"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\.venv\Scripts\pythonw.exe"; Parameters: """{app}\launcher\launcher.py"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Start the {#AppName} (backend + web app) and open it in the browser"; Tasks: desktopicon
Name: "{autoprograms}\Uninstall {#AppName}"; Filename: "{uninstallexe}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Remove {#AppName} from this computer"
Name: "{autoprograms}\{#AppName} - finish setup"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\setup\setup-env.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Set up the Python, design-tool and web-app environments again (repair)"
Name: "{autoprograms}\{#AppName} - set up all optional tools"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\setup\setup-env.ps1"" -WithOptionalTools"; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Set up the design, mesh and schematic tools and Claude Code now (about 3 GB), instead of where each is first needed: for a computer that will be offline"
Name: "{autoprograms}\{#AppName} - set up the DRC service"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\packaging\windows\drc-service-setup.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Lock the DRC rule decks in user_data\drc_vault to the DRC service (asks for administrator rights). The Design tab's Start DRC service does it when it finds a new deck."
Name: "{autoprograms}\{#AppName} - unlock the DRC rules"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\packaging\windows\drc-unlock.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Type your DRC passphrase once after each start of the service: the DRC service decrypts the rules into its memory"
Name: "{autoprograms}\{#AppName} - edit the DRC rules"; Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\packaging\windows\drc-edit.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\launcher\icons\qudes.ico"; Comment: "Edit the encrypted DRC rule decks with your passphrase (asks for administrator rights)"

[Run]
Filename: "{app}\.venv\Scripts\pythonw.exe"; Parameters: """{app}\launcher\launcher.py"""; WorkingDir: "{app}"; Description: "Start {#AppName}"; Flags: nowait postinstall skipifsilent; Check: EnvReady

[Code]
var
  EnvOk: Boolean;
  PurgeData: Boolean;

function EnvReady: Boolean;
begin
  Result := EnvOk;
end;

function PowerShell(const Args, WorkDir: String; Show: Integer): Integer;
var
  Code: Integer;
begin
  if not Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass ' + Args, WorkDir, Show, ewWaitUntilTerminated, Code) then
    Code := -1;
  Result := Code;
end;

// The app is running while its ports (backend 8767, web app 5174) are taken.
function AppRunning: Boolean;
begin
  Result := PowerShell('-Command "if (Get-NetTCPConnection -LocalPort 8767,5174 -State Listen -ErrorAction SilentlyContinue) { exit 1 } else { exit 0 }"', '', SW_HIDE) = 1;
end;

function InstalledVersion: String;
begin
  Result := '';
  // Inno Setup keeps the uninstall entry under the AppId, with _is1 appended.
  if not RegQueryStringValue(HKCU, '{#UninstallKey}\{82DF715B-2094-4ED8-9C1A-194ED0D46288}_is1', 'DisplayVersion', Result) then
    Result := '';
end;

function InitializeSetup: Boolean;
var
  Old: String;
begin
  Result := True;
  if ExpandConstant('{param:IGNORERUNNING|0}') <> '1' then
    while AppRunning do
    begin
      // an unattended setup cannot be asked to retry: stop instead of waiting for ever
      if WizardSilent then
      begin
        Result := False;
        Exit;
      end;
      if MsgBox('{#AppName} seems to be running. Close its small window to quit it, then click Retry.', mbError, MB_RETRYCANCEL) = IDCANCEL then
      begin
        Result := False;
        Exit;
      end;
    end;
  Old := InstalledVersion;
  if Old <> '' then
  begin
    ExtractTemporaryFile('compare-version.ps1');
    // exit code 2: this setup is older than what is installed
    if PowerShell('-File "' + ExpandConstant('{tmp}\compare-version.ps1') + '" "{#AppVersion}" "' + Old + '"', '', SW_HIDE) = 2 then
      if MsgBox('Version ' + Old + ' is installed, which is newer than this setup ({#AppVersion}).' + #13#10 + 'Install the older version anyway?', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDNO then
        Result := False;
  end;
end;

function InitializeUninstall: Boolean;
begin
  Result := True;
  if ExpandConstant('{param:IGNORERUNNING|0}') <> '1' then
    while AppRunning do
    begin
      if UninstallSilent then
      begin
        Result := False;
        Exit;
      end;
      if MsgBox('{#AppName} seems to be running. Close its small window to quit it, then click Retry.', mbError, MB_RETRYCANCEL) = IDCANCEL then
      begin
        Result := False;
        Exit;
      end;
    end;
end;

// What is yours stays unless the user says so (silent uninstall: /PURGE=1): user_data (saved layouts, schematics, the
// settings with the GitHub token, unsent bug reports, logs) custom_components (your components and the Component
// Builder's) and design_templates in the install folder. The environments are created after the copy, so the uninstaller does not know
// them: this removes the whole folder but what is yours.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  App, Keep: String;
  Code: Integer;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    // Inno leaves behind what it cannot delete itself: Julia's package manager gives its files a permission set with no
    // Delete right (not even for the owner), and the environments hold thousands of files and long paths. As the owner
    // the permissions can be reset to the inherited ones; then finish the job, everything but the uninstaller (removed
    // on exit).
    App := ExpandConstant('{app}');
    if PurgeData then
      Keep := ''
    else
      Keep := ' -and $_.Name -ne ''user_data'' -and $_.Name -ne ''custom_components'' -and $_.Name -ne ''design_templates''';
    if DirExists(App) then
      Exec('icacls.exe', '"' + App + '" /reset /T /C /Q', '', SW_HIDE, ewWaitUntilTerminated, Code);
    if DirExists(App) then
      Exec('powershell.exe', '-NoProfile -ExecutionPolicy Bypass -Command "$p = ''\\?\' + App + '''; ' +
           'Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike ''unins000*''' + Keep + ' } | ' +
           'ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }"',
           '', SW_HIDE, ewWaitUntilTerminated, Code);
    // the folder itself can only go once this uninstaller has exited and removed itself (kept when it holds yours)
    if PurgeData and DirExists(App) then
      Exec('cmd.exe', '/c ping 127.0.0.1 -n 6 >nul & rd /s /q "' + App + '"', '', SW_HIDE, ewNoWait, Code);
  end;
  if CurUninstallStep = usUninstall then
  begin
    App := ExpandConstant('{app}');
    // The DRC service, if it was set up: its task, account and home go and the rule decks are unlocked (so they can be
    // kept or deleted with user_data). Asks for administrator rights; nothing happens when there is no service.
    if FileExists(App + '\packaging\windows\drc-service-setup.ps1') then
      PowerShell('-File "' + App + '\packaging\windows\drc-service-setup.ps1" -Uninstall', App, SW_HIDE);
    if UninstallSilent then
      PurgeData := ExpandConstant('{param:PURGE|0}') = '1'
    else
      PurgeData := MsgBox('Also delete your {#AppName} files and settings?' + #13#10 + #13#10 +
                          App + '\user_data' + #13#10 + '(saved layouts and schematics, site.json, the GitHub token, reports that have not been sent yet)' + #13#10 + #13#10 +
                          App + '\custom_components' + #13#10 + '(your components and the ones the Component builder made)' + #13#10 + #13#10 +
                          App + '\design_templates' + #13#10 + '(your design templates)' + #13#10 + #13#10 +
                          'No keeps them in the folder.', mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  end;
end;

// A fresh install needs about 10 GB on the install drive (files + Python packages + design / mesh tools + web app); the check
// is repeated here because Inno's own disk-space test is only advisory. An upgrade (environment already there) is exempt.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Free, Total: Int64;
  Drive: String;
begin
  Result := '';
  if DirExists(ExpandConstant('{app}\.venv')) then
    Exit;
  Drive := ExtractFileDrive(ExpandConstant('{app}'));
  if (Length(Drive) = 2) and GetSpaceOnDisk64(Drive + '\', Free, Total) then
    if (Free div 1073741824) < 10 then
      Result := 'There is not enough free disk space on drive ' + Drive + ' (' + IntToStr(Free div 1048576) + ' MB free, about 10240 MB are needed for the program and its Python environment).' + #13#10 + #13#10 +
                'Free up space or choose a folder on another drive, then run the setup again.';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Extra: String;
begin
  if CurStep = ssPostInstall then
  begin
    if ExpandConstant('{param:NOENV|0}') = '1' then
    begin
      EnvOk := True;
      Exit;
    end;
    WizardForm.StatusLabel.Caption := 'Setting up the environments in the console window (several minutes the first time) ...';
    WizardForm.FilenameLabel.Caption := '';
    Extra := '';
    if WizardSilent then
      Extra := ' -Quiet';
    EnvOk := PowerShell('-File "' + ExpandConstant('{app}\setup\setup-env.ps1') + '" -InstallDir "' + ExpandConstant('{app}') + '"' + Extra, ExpandConstant('{app}'), SW_SHOW) = 0;
    if not EnvOk and not WizardSilent then
      MsgBox('The app was copied, but its environments are not ready (see the console window for the reason).' + #13#10 +
             'Fix the problem and run "{#AppName} - finish setup" from the Start menu.', mbError, MB_OK);
  end;
end;
