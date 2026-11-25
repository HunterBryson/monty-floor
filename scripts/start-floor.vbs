Set fso = CreateObject("Scripting.FileSystemObject")
Set WshShell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(scriptDir)

nodeExe = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(nodeExe) Then
  nodeExe = "node"
End If

serverJs = fso.BuildPath(repoRoot, "server\index.mjs")
WshShell.CurrentDirectory = repoRoot
WshShell.Run """" & nodeExe & """ """ & serverJs & """", 0, False
