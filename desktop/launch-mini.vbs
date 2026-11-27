Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\WorkSpace\code\token-dashboard"
sh.Run """C:\Program Files\nodejs\node.exe"" ""D:\WorkSpace\code\token-dashboard\scripts\launch-mini.mjs""", 0, False

