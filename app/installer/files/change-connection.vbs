' Connects this computer to a Studio with a new connection code (for example after the website address changed).
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
code = Trim(InputBox("Paste the connection code from the Studio website" & vbCrLf & "(Render locally > Connect this computer):", "SpeakSharp Render"))
If code = "" Then WScript.Quit
Set f = fso.CreateTextFile(root & "\pairing.txt", True)
f.Write code
f.Close
sh.Run "taskkill /F /T /IM speaksharp-render.exe", 0, True
rc = sh.Run("""" & root & "\bin\speaksharp-render.exe"" """ & root & "\app\agent\setup.mjs"" --code-file """ & root & "\pairing.txt"" --config """ & root & "\config.json""", 0, True)
If fso.FileExists(root & "\pairing.txt") Then fso.DeleteFile root & "\pairing.txt"
If rc = 0 Then
  sh.Run """" & root & "\bin\speaksharp-render.exe"" """ & root & "\app\agent\launch.mjs""", 0, False
  MsgBox "Connected. The helper is running and will start with Windows.", 64, "SpeakSharp Render"
Else
  detail = ""
  If fso.FileExists(root & "\logs\setup-error.txt") Then detail = fso.OpenTextFile(root & "\logs\setup-error.txt").ReadAll
  MsgBox "Could not connect." & vbCrLf & vbCrLf & detail, 48, "SpeakSharp Render"
End If
