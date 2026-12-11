Unicode true
Name "NetDeck installer call probe"
OutFile "../release/netdeck-installer-call-probe.exe"
RequestExecutionLevel user
SilentInstall silent
Section
  FileOpen $9 "$EXEDIR\netdeck-installer-call-probe.log" w
  FileWrite $9 "START$\r$\n"
  ExecWait '"$SYSDIR\ie4uinit.exe" -show' $0
  FileWrite $9 "IE4UINIT_EXIT=$0$\r$\n"
  WriteRegStr HKCU "Software\NetDeckInstallerCallProbe" "Value" "ok"
  FileWrite $9 "REGISTRY_WRITTEN$\r$\n"
  DeleteRegKey HKCU "Software\NetDeckInstallerCallProbe"
  FileWrite $9 "DONE$\r$\n"
  FileClose $9
  SetErrorLevel 0
SectionEnd
