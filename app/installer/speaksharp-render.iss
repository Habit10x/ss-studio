; SpeakSharp Render: renders the Studio website's videos on this computer.
; Build with:  node installer/build.mjs   (it stages the files and calls ISCC with Stage / AppVersion / OutDir)
#ifndef Stage
  #error Stage is required (use: node installer/build.mjs)
#endif
#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef OutDir
  #define OutDir "..\dist"
#endif

[Setup]
AppId={{6F2A7C1E-5B3D-4E8A-9C21-7D4B0E9A1F35}
AppName=SpeakSharp Render
AppVersion={#AppVersion}
AppPublisher=SpeakSharp
DefaultDirName={localappdata}\SpeakSharp Render
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutDir}
OutputBaseFilename=SpeakSharp-Render-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
UninstallDisplayName=SpeakSharp Render (renders videos on this computer)
SetupLogging=yes
CloseApplications=no
RestartApplications=no

[Tasks]
Name: "startup"; Description: "Start automatically when I sign in to Windows"; GroupDescription: "Background helper:"

[Dirs]
Name: "{app}\logs"
Name: "{app}\cache"

[InstallDelete]
; an upgrade replaces the program files completely (config.json, cache and logs are kept)
Type: filesandordirs; Name: "{app}\app"
Type: filesandordirs; Name: "{app}\browsers"
Type: filesandordirs; Name: "{app}\bin"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\SpeakSharp Render\Start rendering"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\start-helper.vbs"""; WorkingDir: "{app}"
Name: "{autoprograms}\SpeakSharp Render\Stop rendering (pause)"; Filename: "{app}\stop-helper.cmd"; WorkingDir: "{app}"
Name: "{autoprograms}\SpeakSharp Render\Open log"; Filename: "{win}\notepad.exe"; Parameters: """{app}\logs\agent.log"""
Name: "{autoprograms}\SpeakSharp Render\Run speed test"; Filename: "{app}\run-speedtest.cmd"; WorkingDir: "{app}"
Name: "{autoprograms}\SpeakSharp Render\Change connection code"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\change-connection.vbs"""; WorkingDir: "{app}"
Name: "{autoprograms}\SpeakSharp Render\Licences and notices"; Filename: "{win}\notepad.exe"; Parameters: """{app}\NOTICES.txt"""
Name: "{autoprograms}\SpeakSharp Render\Uninstall SpeakSharp Render"; Filename: "{uninstallexe}"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "SpeakSharp Render"; ValueData: """{sys}\wscript.exe"" ""{app}\start-helper.vbs"""; Flags: uninsdeletevalue; Tasks: startup

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /T /IM speaksharp-render.exe"; RunOnceId: "StopHelper"; Flags: runhidden
; tell the website to forget this computer (best effort: if it is offline, use Revoke on the website)
Filename: "{app}\bin\speaksharp-render.exe"; Parameters: """{app}\app\agent\agent.mjs"" --disconnect --config ""{app}\config.json"""; WorkingDir: "{app}"; RunOnceId: "Disconnect"; Flags: runhidden; Check: HasConfig

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
var
  CodePage: TInputQueryWizardPage;
  ClipChecked: Boolean;

function HasConfig: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\config.json'));
end;

{ the wizard pages run before the install folder is set (also in silent mode): ask for the chosen folder instead }
function HasConfigInChosenFolder: Boolean;
begin
  Result := FileExists(AddBackslash(WizardDirValue) + 'config.json');
end;

procedure InitializeWizard;
begin
  CodePage := CreateInputQueryPage(wpWelcome, 'Connect this computer',
    'Paste the connection code from your Studio website',
    'On the website open "Render locally" and click "Connect this computer". Copy the connection code and paste it below.' + #13#10#13#10 +
    'Updating an existing installation? Leave it empty to keep the current connection.');
  CodePage.Add('Connection code:', False);
  CodePage.Edits[0].Text := ExpandConstant('{param:CODE|}');
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Tmp, Clip: String;
  S: AnsiString;
  RC: Integer;
begin
  { if the website just copied the code, fill it in so nothing has to be pasted }
  if (CurPageID = CodePage.ID) and (not ClipChecked) then
  begin
    ClipChecked := True;
    if Trim(CodePage.Edits[0].Text) = '' then
    begin
      Tmp := ExpandConstant('{tmp}\clip.txt');
      if Exec(ExpandConstant('{cmd}'), '/C powershell -NoProfile -NonInteractive -Command "Get-Clipboard -Raw" > "' + Tmp + '"', '', SW_HIDE, ewWaitUntilTerminated, RC) then
        if LoadStringFromFile(Tmp, S) then
        begin
          Clip := Trim(String(S));
          if Copy(Clip, 1, 5) = 'ssc1.' then CodePage.Edits[0].Text := Clip;
        end;
    end;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  C: String;
begin
  Result := True;
  if CurPageID = CodePage.ID then
  begin
    C := Trim(CodePage.Edits[0].Text);
    if C = '' then
    begin
      if not HasConfigInChosenFolder then
      begin
        MsgBox('Please paste the connection code from the Studio website.', mbInformation, MB_OK);
        Result := False;
      end;
    end
    else if (Copy(C, 1, 5) <> 'ssc1.') or (Length(C) < 24) then
    begin
      MsgBox('That does not look like a connection code. It starts with "ssc1." and is copied from the website under Render locally > Connect this computer.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  RC: Integer;
begin
  { an upgrade replaces files the running helper holds }
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM speaksharp-render.exe', '', SW_HIDE, ewWaitUntilTerminated, RC);
  Sleep(800);
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  C, App, Msg: String;
  Err: AnsiString;
  RC: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    C := Trim(CodePage.Edits[0].Text);
    if C <> '' then
    begin
      App := ExpandConstant('{app}');
      { the code goes through a file, never a command line }
      SaveStringToFile(App + '\pairing.txt', AnsiString(C), False);
      if not (Exec(App + '\bin\speaksharp-render.exe', '"' + App + '\app\agent\setup.mjs" --code-file "' + App + '\pairing.txt" --config "' + App + '\config.json"', App, SW_HIDE, ewWaitUntilTerminated, RC) and (RC = 0)) then
      begin
        Msg := 'SpeakSharp Render was installed, but it could not connect to the Studio.';
        if LoadStringFromFile(App + '\logs\setup-error.txt', Err) then Msg := Msg + #13#10#13#10 + String(Err);
        Msg := Msg + #13#10#13#10 + 'Choose "Change connection code" in the Start menu to try again with a new code.';
        Log(Msg);
        if not WizardSilent then MsgBox(Msg, mbError, MB_OK);
      end;
      DeleteFile(App + '\pairing.txt');
    end;
    { start the helper now (no window). This is here and not in [Run] because [Run] executes before this code, when there is no connection yet }
    if HasConfig then
      Exec(ExpandConstant('{sys}\wscript.exe'), '"' + ExpandConstant('{app}\start-helper.vbs') + '"', ExpandConstant('{app}'), SW_HIDE, ewNoWait, RC);
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  RC: Integer;
begin
  { stop the helper and anything it started once more right before the files are deleted, and give Windows a moment to
    release them: removing it while a video is rendering used to leave the bin folder behind }
  if CurUninstallStep = usUninstall then
  begin
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /IM speaksharp-render.exe', '', SW_HIDE, ewWaitUntilTerminated, RC);
    Sleep(3000);
  end;
end;
