' Starts the SpeakSharp Render helper with no window. Safe to run twice: a second copy exits at once.
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = root
sh.Run """" & root & "\bin\speaksharp-render.exe"" """ & root & "\app\agent\launch.mjs""", 0, False
