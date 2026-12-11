' Hidden launcher for mcp-tunnel Windows Scheduled Task (portable relative path)
Set fso = CreateObject("Scripting.FileSystemObject")
Set ws = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
nodeExe = "node"
If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
  nodeExe = "C:\Program Files\nodejs\node.exe"
End If
ws.CurrentDirectory = scriptDir
ws.Run """" & nodeExe & """ """ & scriptDir & "\mcp-tunnel.js"" start", 0, True
