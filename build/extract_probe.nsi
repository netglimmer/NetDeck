Unicode true
Name "NetDeck extract probe"
OutFile "../release/netdeck-extract-probe.exe"
RequestExecutionLevel user
ShowInstDetails show
Section
  FileOpen $9 "$EXEDIR\windows-293-extract-probe-nsis.log" w
  FileWrite $9 "START$\r$\n"
  SetOutPath "$PLUGINSDIR"
  File "extract_payload.ps1"
  FileWrite $9 "SCRIPT_RELEASED$\r$\n"
  Delete "$TEMP\netdeck-extract.log"
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\extract_payload.ps1" -Source "\\tsclient\release\NetDeck-2.9.3-setup.exe" -Destination "$TEMP\NetDeck-extract-probe" -Log "$TEMP\netdeck-extract.log"' $0
  FileWrite $9 "POWERSHELL_EXIT=$0$\r$\n"
  StrCmp $0 "0" 0 failed
  SetErrorLevel 0
  Goto done
failed:
  IfFileExists "$TEMP\netdeck-extract.log" 0 failed_done
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /d /c type "$TEMP\netdeck-extract.log"' Pop $1
failed_done:
  SetErrorLevel 2
done:
  FileClose $9
SectionEnd
