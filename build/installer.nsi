; NetDeck installer — per-user default path, selectable directory, staged in-place upgrade.
Unicode true
; The large runtime is appended as a ZIP overlay after NSIS compilation to avoid
; NSIS 3.11 memory-map crashes when compressing large payload blocks on Linux.
SetCompressor lzma
SetCompressorDictSize 32

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef VERSION
  !define VERSION "2.9.14"
!endif
!ifndef OUTPUT_FILE
  !define OUTPUT_FILE "../release/NetDeck-2.9.14-setup.exe"
!endif
!ifndef APP_ICON
  !define APP_ICON "../netdeck/assets/netdeck.ico"
!endif

!define APP_NAME "NetDeck"
!define APP_PUBLISHER "Netglimmer 工作室"
!define APP_EXE "NetDeck.exe"
!define APP_REG "Software\NetDeck"
!define UNINST_REG "Software\Microsoft\Windows\CurrentVersion\Uninstall\NetDeck"
!define INSTALL_MARKER ".netdeck-install"
!define INSTALL_MANIFEST ".netdeck-files"

Name "${APP_NAME} ${VERSION}"
BrandingText "NetDeck · Netglimmer 工作室"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\NetDeck"
InstallDirRegKey HKCU "${APP_REG}" "InstallDir"
RequestExecutionLevel user
ShowInstDetails show
ShowUninstDetails show

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${APP_NAME}"
VIAddVersionKey "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey "FileDescription" "NetDeck 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}.0"
VIAddVersionKey "ProductVersion" "${VERSION}.0"
VIAddVersionKey "LegalCopyright" "NetDeck · ${APP_PUBLISHER}"

!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 NetDeck ${VERSION}"
!define MUI_WELCOMEPAGE_TEXT "NetDeck 是面向网络工程师、开发者与极客的轻量单兵工作台。$\r$\n$\r$\n安装程序会写入所选目录，并创建开始菜单与桌面快捷方式。重复运行本安装程序可直接覆盖升级，已保存的连接与设置不会被删除。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 NetDeck 的安装位置。升级时此处会沿用上次的安装目录。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "启动 NetDeck"
!define MUI_FINISHPAGE_LINK "访问 Netglimmer 工作室"
!define MUI_FINISHPAGE_LINK_LOCATION "https://www.netglimmer.cn"
!define MUI_UNCONFIRMPAGE_TEXT_TOP "将卸载 NetDeck。默认保留本机配置与保存的连接（$APPDATA\NetDeck）。"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH

!insertmacro MUI_LANGUAGE "SimpChinese"

Var InstallStage
Var InstallBackup
Var HadPrevious
Var Swapped
Var OwnedFileResult
Var PreserveFailed
Var UninstallFailed
Var ManifestPass

!macro StopInstalledApp un
Function ${un}StopInstalledApp
  CreateDirectory "$TEMP\netdeck-installer-${VERSION}"
  SetOutPath "$TEMP\netdeck-installer-${VERSION}"
  File "stop_installed_app.ps1"
  Delete "$TEMP\netdeck-stop.log"
  nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$TEMP\netdeck-installer-${VERSION}\stop_installed_app.ps1" -TargetExe "$INSTDIR\${APP_EXE}" -LogPath "$TEMP\netdeck-stop.log"'
  Pop $0
  Pop $1
  RMDir /r "$TEMP\netdeck-installer-${VERSION}"
FunctionEnd
!macroend
!insertmacro StopInstalledApp ""
!insertmacro StopInstalledApp "un."

; Entries are children-first so uninstall can remove owned directories without recursion.
Function WriteInstallManifest
Push $R0
Push $R1
Exch 2
Pop $R0
Exch 2
Pop $R1
Push $R2
Push $R3
Push $R4
FindFirst $R2 $R3 "$R0\*.*"
manifest_next:
StrCmp $R3 "" manifest_done
StrCmp $R3 "." manifest_advance
StrCmp $R3 ".." manifest_advance
StrCmp $R3 "${INSTALL_MANIFEST}" manifest_advance
StrCpy $R4 "$R0\$R3"
IfFileExists "$R4\*.*" 0 manifest_file
Push "$R1$R3\"
Push "$R4"
Call WriteInstallManifest
FileWrite $5 "D:$R1$R3$\r$\n"
Goto manifest_advance
manifest_file:
FileWrite $5 "F:$R1$R3$\r$\n"
manifest_advance:
FindNext $R2 $R3
Goto manifest_next
manifest_done:
FindClose $R2
Pop $R4
Pop $R3
Pop $R2
Pop $R1
Pop $R0
FunctionEnd

Function IsOwnedInstallFile
Exch $R0
Push $R1
Push $R2
Push $R3
StrCpy $OwnedFileResult 0
IfFileExists "$InstallBackup\${INSTALL_MANIFEST}" 0 owned_open_failed
FileOpen $R1 "$InstallBackup\${INSTALL_MANIFEST}" r
IfErrors owned_open_failed
StrCpy $R2 "F:$R0$\r$\n"
owned_check_next:
FileRead $R1 $R3
IfErrors owned_check_done
StrCmp $R3 $R2 0 owned_check_next
StrCpy $OwnedFileResult 1
owned_check_done:
FileClose $R1
Goto owned_check_finished
owned_open_failed:
ClearErrors
owned_check_finished:
Pop $R3
Pop $R2
Pop $R1
Pop $R0
ClearErrors
FunctionEnd

; Keep unrelated files when the user selected a shared directory for an upgrade.
Function PreserveUnknownFiles
Push $R0
Push $R1
Exch 2
Pop $R0
Exch 2
Pop $R1
Push $R2
Push $R3
Push $R4
Push $R5
Push $R6
ClearErrors
FindFirst $R2 $R3 "$R0\*.*"
preserve_next:
StrCmp $PreserveFailed 1 preserve_done
StrCmp $R3 "" preserve_done
StrCmp $R3 "." preserve_advance
StrCmp $R3 ".." preserve_advance
StrCpy $R4 "$R0\$R3"
IfFileExists "$R4\*.*" 0 preserve_file
ClearErrors
CreateDirectory "$R1\$R3"
IfErrors preserve_operation_failed
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "PRESERVE_DIR:$R3$\r$\n"
!endif
Push "$R1\$R3\"
Push "$R4"
Call PreserveUnknownFiles
StrCmp $PreserveFailed 1 preserve_done
Goto preserve_advance
preserve_file:
IfFileExists "$R1\$R3" preserve_advance
StrLen $R5 "$InstallBackup"
StrCpy $R6 $R4 "" $R5
StrCpy $R6 $R6 "" 1
Push $R6
Call IsOwnedInstallFile
StrCmp $OwnedFileResult 1 preserve_advance
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "PRESERVE_FILE:$R6$\r$\n"
!endif
ClearErrors
CopyFiles /SILENT "$R4" "$R1\$R3"
IfErrors preserve_operation_failed
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "PRESERVE_FILE_OK:$R6$\r$\n"
!endif
preserve_advance:
FindNext $R2 $R3
Goto preserve_next
preserve_operation_failed:
StrCpy $PreserveFailed 1
preserve_done:
FindClose $R2
Pop $R6
Pop $R5
Pop $R4
Pop $R3
Pop $R2
Pop $R1
Pop $R0
FunctionEnd

Section "NetDeck 主程序" SEC_MAIN
SectionIn RO
Call StopInstalledApp
!ifdef DEBUG_INSTALL_LOG
  FileOpen $9 "$TEMP\netdeck-install-debug.log" w
  FileWrite $9 "SECTION_START$\r$\n"
  FileWrite $9 "STOP_APP_DONE$\r$\n"
!endif
Sleep 600
StrCmp $0 "0" 0 stop_app_failed

StrCpy $InstallStage "$INSTDIR.netdeck-stage-${VERSION}"
StrCpy $InstallBackup "$INSTDIR.netdeck-backup-${VERSION}"
StrCpy $HadPrevious 0
StrCpy $Swapped 0
IfFileExists "$InstallStage\*.*" stage_conflict
IfFileExists "$InstallBackup\*.*" backup_conflict
CreateDirectory "$TEMP\netdeck-installer-${VERSION}"
SetOutPath "$TEMP\netdeck-installer-${VERSION}"
File "extract_payload.ps1"
Delete "$TEMP\netdeck-extract.log"
nsExec::ExecToStack '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "$TEMP\netdeck-installer-${VERSION}\extract_payload.ps1" -Source "$EXEPATH" -Destination "$InstallStage" -Log "$TEMP\netdeck-extract.log"'
Pop $0
Pop $1
RMDir /r "$TEMP\netdeck-installer-${VERSION}"
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "EXTRACT_RETURNED_$0$\r$\n"
!endif
StrCmp $0 "0" 0 expand_failed
ClearErrors
SetOutPath "$TEMP"
File "/oname=$InstallStage\netdeck.ico" "${APP_ICON}"
IfErrors expand_failed
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "ICON_STAGED$\r$\n"
!endif
Goto expand_complete
expand_failed:
SetErrorLevel 1
DetailPrint "主程序解压失败，旧版本未被修改。"
IfSilent expand_failed_cleanup
MessageBox MB_OK|MB_ICONEXCLAMATION "主程序解压失败，旧版本未被修改。$\r$\n$\r$\n诊断日志：$TEMP\netdeck-extract.log" IDOK expand_failed_cleanup
expand_failed_cleanup:
RMDir /r "$InstallStage"
Abort
expand_complete:
FileOpen $5 "$InstallStage\${INSTALL_MARKER}" w
FileWrite $5 "${VERSION}"
FileClose $5
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "MARKER_WRITTEN$\r$\n"
!endif
WriteUninstaller "$InstallStage\Uninstall.exe"
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "UNINSTALLER_WRITTEN$\r$\n"
!endif
IfErrors 0 stage_complete
DetailPrint "文件暂存失败，旧版本未被修改。"
RMDir /r "$InstallStage"
Abort
stage_complete:
IfFileExists "$InstallStage\${APP_EXE}" 0 stage_invalid
IfFileExists "$InstallStage\resources\app.asar" 0 stage_invalid
FileOpen $5 "$InstallStage\${INSTALL_MANIFEST}" w
Push ""
Push "$InstallStage"
Call WriteInstallManifest
FileClose $5
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "MANIFEST_WRITTEN$\r$\n"
!endif

SetOutPath "$TEMP"
IfFileExists "$INSTDIR\*.*" 0 fresh_install
ClearErrors
Rename "$INSTDIR" "$InstallBackup"
IfErrors replace_failed
StrCpy $HadPrevious 1
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "PREVIOUS_RENAMED$\r$\n"
!endif
fresh_install:
ClearErrors
Rename "$InstallStage" "$INSTDIR"
IfErrors swap_failed
StrCpy $Swapped 1
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "STAGE_SWAPPED$\r$\n"
!endif

; These paths belonged to older packages and are intentionally not carried forward.
RMDir /r "$InstallBackup\resources\app"
RMDir /r "$InstallBackup\resources\app.asar.unpacked"
Delete "$InstallBackup\electron.exe"
StrCpy $0 0
${If} $HadPrevious = 1
  ClearErrors
  StrCpy $PreserveFailed 0
  Push "$INSTDIR"
  Push "$InstallBackup"
  Call PreserveUnknownFiles
  StrCmp $PreserveFailed 1 preserve_failed
  !ifdef DEBUG_INSTALL_LOG
    FileWrite $9 "UNKNOWN_FILES_PRESERVED$\r$\n"
  !endif
${EndIf}

RMDir /r "$InstallBackup"
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "BACKUP_REMOVED$\r$\n"
!endif
Goto installed
stop_app_failed:
SetErrorLevel 1
DetailPrint "无法停止正在运行的 NetDeck，请手动退出后重试。旧版本未被修改。"
IfSilent stop_app_failed_done
MessageBox MB_OK|MB_ICONEXCLAMATION "无法停止正在运行的 NetDeck，请手动退出后重试。$\r$\n$\r$\n旧版本未被修改。$\r$\n诊断日志：$TEMP\netdeck-stop.log" IDOK stop_app_failed_done
stop_app_failed_done:
Quit
stage_conflict:
DetailPrint "发现残留的安装暂存目录，请先移除：$InstallStage"
Abort
backup_conflict:
DetailPrint "发现残留的安装备份目录，请先移除：$InstallBackup"
Abort
stage_invalid:
DetailPrint "安装文件不完整，旧版本未被修改。"
RMDir /r "$InstallStage"
Abort
replace_failed:
DetailPrint "无法移动旧安装目录，旧版本未被修改。"
RMDir /r "$InstallStage"
Abort
swap_failed:
${If} $HadPrevious = 1
  Rename "$InstallBackup" "$INSTDIR"
  IfErrors 0 swap_failed_cleaned
  DetailPrint "升级失败，旧版本保留在：$InstallBackup"
  Abort
${EndIf}
swap_failed_cleaned:
RMDir /r "$InstallStage"
DetailPrint "安装目录替换失败，已恢复旧版本。"
Abort
preserve_failed:
RMDir /r "$INSTDIR"
Rename "$InstallBackup" "$INSTDIR"
IfErrors 0 preserve_failed_cleaned
DetailPrint "升级失败，旧版本保留在：$InstallBackup"
Abort
preserve_failed_cleaned:
DetailPrint "保留共享目录文件失败，已恢复旧版本。"
Abort
installed:

CreateDirectory "$SMPROGRAMS\NetDeck"
CreateShortCut "$SMPROGRAMS\NetDeck\NetDeck.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\netdeck.ico" 0
CreateShortCut "$SMPROGRAMS\NetDeck\卸载 NetDeck.lnk" "$INSTDIR\Uninstall.exe"
CreateShortCut "$DESKTOP\NetDeck.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\netdeck.ico" 0
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "SHORTCUTS_DONE$\r$\n"
!endif
ExecWait '"$SYSDIR\ie4uinit.exe" -show' $0
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "ICON_REFRESH_RETURNED_$0$\r$\n"
!endif

WriteRegStr HKCU "${APP_REG}" "InstallDir" "$INSTDIR"
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "REG_INSTALLDIR_DONE$\r$\n"
!endif
WriteRegStr HKCU "${APP_REG}" "Version" "${VERSION}"
WriteRegStr HKCU "${UNINST_REG}" "DisplayName" "${APP_NAME}"
WriteRegStr HKCU "${UNINST_REG}" "DisplayVersion" "${VERSION}"
WriteRegStr HKCU "${UNINST_REG}" "Publisher" "${APP_PUBLISHER}"
WriteRegStr HKCU "${UNINST_REG}" "DisplayIcon" "$INSTDIR\netdeck.ico"
WriteRegStr HKCU "${UNINST_REG}" "InstallLocation" "$INSTDIR"
WriteRegStr HKCU "${UNINST_REG}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
WriteRegStr HKCU "${UNINST_REG}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
WriteRegDWORD HKCU "${UNINST_REG}" "NoModify" 1
WriteRegDWORD HKCU "${UNINST_REG}" "NoRepair" 1
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "REGISTRY_DONE$\r$\n"
!endif
${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "SIZE_DONE$\r$\n"
!endif
IntFmt $0 "0x%08X" $0
WriteRegDWORD HKCU "${UNINST_REG}" "EstimatedSize" "$0"
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "SECTION_END$\r$\n"
  FileClose $9
!endif
SectionEnd

Section "Uninstall"
Call un.StopInstalledApp
Sleep 600
StrCmp $0 "0" 0 uninstall_stop_failed
StrCpy $UninstallFailed 0
!ifdef DEBUG_INSTALL_LOG
  FileOpen $9 "$TEMP\netdeck-uninstall-debug.log" w
  FileWrite $9 "UNINSTALL_START$\r$\n"
!endif

Delete "$DESKTOP\NetDeck.lnk"
RMDir /r "$SMPROGRAMS\NetDeck"
IfSilent keep_data
MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除 NetDeck 的本机配置、保存的连接与日志？$\r$\n$\r$\n位置：$APPDATA\NetDeck$\r$\n选择“否”将保留这些数据，方便以后重新安装继续使用。" IDNO keep_data
RMDir /r "$APPDATA\NetDeck"
keep_data:
IfFileExists "$INSTDIR\${INSTALL_MANIFEST}" 0 legacy_uninstall
StrCpy $ManifestPass 1
FileOpen $4 "$INSTDIR\${INSTALL_MANIFEST}" r
manifest_read:
ClearErrors
FileRead $4 $1
IfErrors manifest_read_done
StrCpy $2 $1 2
StrCpy $3 $1 "" 2
StrLen $0 $3
IntOp $0 $0 - 2
StrCpy $3 $3 $0
StrCmp $2 "F:" 0 manifest_directory
StrCmp $ManifestPass 2 manifest_read
Push $R5
StrCpy $R5 0
manifest_delete_retry:
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "DELETE_TRY:$3:$R5$\r$\n"
!endif
ClearErrors
Delete "$INSTDIR\$3"
IfErrors manifest_delete_wait
IfFileExists "$INSTDIR\$3" 0 manifest_deleted
manifest_delete_wait:
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "DELETE_RETRY:$3:$R5$\r$\n"
!endif
IntOp $R5 $R5 + 1
StrCmp $R5 20 manifest_delete_failed
Sleep 250
Goto manifest_delete_retry
manifest_delete_failed:
StrCpy $UninstallFailed 1
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "DELETE_FAILED:$3$\r$\n"
!endif
DetailPrint "文件仍被占用，未能删除：$INSTDIR\$3"
Pop $R5
Goto manifest_read
manifest_deleted:
!ifdef DEBUG_INSTALL_LOG
  FileWrite $9 "DELETE_OK:$3$\r$\n"
!endif
Pop $R5
Goto manifest_read
manifest_directory:
StrCmp $ManifestPass 2 manifest_remove_directory
Goto manifest_read
manifest_remove_directory:
RMDir "$INSTDIR\$3"
Goto manifest_read
manifest_read_done:
FileClose $4
StrCmp $ManifestPass 1 manifest_second_pass
Goto manifest_finished
manifest_second_pass:
StrCpy $ManifestPass 2
ClearErrors
FileOpen $4 "$INSTDIR\${INSTALL_MANIFEST}" r
IfErrors manifest_finished
Goto manifest_read
manifest_finished:
Delete "$INSTDIR\${INSTALL_MANIFEST}"
Delete "$INSTDIR\${INSTALL_MARKER}"
Goto uninstall_finish
uninstall_stop_failed:
SetErrorLevel 1
DetailPrint "无法停止正在运行的 NetDeck，请手动退出后重试。卸载已取消。"
IfSilent uninstall_stop_failed_done
MessageBox MB_OK|MB_ICONEXCLAMATION "无法停止正在运行的 NetDeck，请手动退出后重试。$\r$\n$\r$\n卸载已取消。$\r$\n诊断日志：$TEMP\netdeck-stop.log" IDOK uninstall_stop_failed_done
uninstall_stop_failed_done:
Quit
legacy_uninstall:
Delete "$INSTDIR\${APP_EXE}"
Delete "$INSTDIR\electron.exe"
Delete "$INSTDIR\resources\app.asar"
Delete "$INSTDIR\netdeck.ico"
RMDir /r "$INSTDIR\resources\app"
RMDir /r "$INSTDIR\resources\app.asar.unpacked"
uninstall_finish:
Delete "$INSTDIR\Uninstall.exe"
RMDir "$INSTDIR"
DeleteRegKey HKCU "${UNINST_REG}"
DeleteRegKey HKCU "${APP_REG}"
ExecWait '"$SYSDIR\ie4uinit.exe" -show' $0
${If} $UninstallFailed = 1
  SetErrorLevel 1
${Else}
  SetErrorLevel 0
${EndIf}
!ifdef DEBUG_INSTALL_LOG
  FileClose $9
!endif
SectionEnd
