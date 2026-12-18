' 공장 PC 현품표 출력 프로그램을 창 없이 켬 (윈도우 시작 프로그램에 바로가기를 둠)
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir & "\.."
sh.Run "node tools\print-agent.mjs", 0, False
