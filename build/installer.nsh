# An update removes the old app before copying the new one, so finish an interrupted one at next sign-in.
!define UPDATE_RUN_ONCE_KEY "Software\Microsoft\Windows\CurrentVersion\RunOnce"
!define UPDATE_RUN_ONCE_NAME "${PRODUCT_NAME} update"

!macro winkUpdateTrace PHASE FIRST LOOPS
!ifndef BUILD_UNINSTALLER
  # The generated flag predicates use $R9 internally.
  Push $R9
  Push $R4
  StrCpy $R4 0
  ${if} ${Errors}
    StrCpy $R4 1
  ${endIf}
  ${if} ${isUpdated}
    Push $0
    Push $1
    Push $2
    Push $3
    Push $4
    Push $5
    Push $6
    Push $7
    Push $8
    Push $9
    ReadEnvStr $0 "APPDATA"
    ${if} $0 != ""
    ${andIf} ${FileExists} "$0\orbit-desktop\logs\*.*"
      # UTC FILETIME uses scalar 100 ns ticks since 1601.
      System::Call 'kernel32::GetSystemTimeAsFileTime(*l .r2)'
      System::Call 'kernel32::GetCurrentProcessId() i .r3'
      System::Call 'shell32::IsUserAnAdmin() i .r7'
      StrCpy $5 0
      ${if} ${Silent}
        StrCpy $5 1
      ${endIf}
      StrCpy $6 0
      ${if} ${isForceRun}
        StrCpy $6 1
      ${endIf}
      StrCpy $4 "utcFileTime=$2 phase=${PHASE} version=${VERSION} pid=$3 silent=$5 forcerun=$6 admin=$7"
      !if "${PHASE}" == "init"
        ClearErrors
        ReadRegStr $9 HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}"
        StrCpy $8 1
        ${if} ${Errors}
          StrCpy $8 0
        ${endIf}
        StrCpy $4 "$4 runonce=$8"
      !else if "${PHASE}" == "ready"
        StrCpy $8 "unknown"
        ${if} $launchLink == $newStartMenuLink
          StrCpy $8 "link"
        ${elseIf} $launchLink == $appExe
          StrCpy $8 "exe"
        ${endIf}
        StrCpy $4 "$4 launch=$8"
        StrCpy $8 0
        ${if} ${FileExists} "$appExe"
          StrCpy $8 1
        ${endIf}
        StrCpy $4 "$4 exe=$8"
        StrCpy $8 0
        ${if} ${FileExists} "$newStartMenuLink"
          StrCpy $8 1
        ${endIf}
        StrCpy $4 "$4 menu=$8"
        StrCpy $8 0
        ${if} ${FileExists} "$newDesktopLink"
          StrCpy $8 1
        ${endIf}
        StrCpy $4 "$4 desktop=$8 keepShortcuts=$keepShortcuts"
        FindWindow $9 "Shell_TrayWnd"
        StrCpy $8 0
        ${if} $9 != 0
          StrCpy $8 1
        ${endIf}
        StrCpy $9 0
        !ifdef ONE_CLICK
          !ifdef RUN_AFTER_FINISH
            ${ifNot} ${Silent}
            ${orIf} ${isForceRun}
              StrCpy $9 1
            ${endIf}
          !else
            ${if} ${isForceRun}
              StrCpy $9 1
            ${endIf}
          !endif
        !else
          ${if} ${isForceRun}
          ${andIf} ${Silent}
            StrCpy $9 1
          ${endIf}
        !endif
        StrCpy $4 "$4 shell=$8 startapp=$9"
      !else
        StrCpy $4 "$4 first=${FIRST} loops=${LOOPS}"
      !endif
      ClearErrors
      FileOpen $1 "$0\orbit-desktop\logs\update-install.log" a
      ${ifNot} ${Errors}
        FileSeek $1 0 END $3
        ${ifNot} ${Errors}
        ${andIf} $3 >= 0
        ${andIf} $3 < 1048576
          StrLen $8 $4
          IntOp $8 $8 + 2
          IntOp $3 $3 + $8
          ${if} $3 <= 1048576
            FileWrite $1 "$4$\r$\n"
          ${endIf}
        ${endIf}
        FileClose $1
      ${endIf}
    ${endIf}
    Pop $9
    Pop $8
    Pop $7
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  ${endIf}
  ${if} $R4 == 1
    SetErrors
  ${else}
    ClearErrors
  ${endIf}
  Pop $R4
  Pop $R9
!endif
!macroend

!macro customInit
  ${if} ${isUpdated}
    !insertmacro winkUpdateTrace "init" "unknown" 0
    WriteRegStr HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}" '"$EXEPATH" --updated /S --force-run /D=$INSTDIR'
  ${endIf}
!macroend

!ifndef BUILD_UNINSTALLER
# Deletes the old version in DIR. ~wink-done stands there first and goes last, so the next setup clears what a scanner still holds.
# A file of its own: a scanner can also hold ~wink-old, and then it can be neither read nor changed.
!macro winkClearOld DIR
  Push $R3
  Push $R4
  Push $R5
  ClearErrors
  FileOpen $R4 "${DIR}\~wink-done" w
  ${ifNot} ${Errors}
    FileClose $R4
    StrCpy $R3 0
    FindFirst $R4 $R5 "${DIR}\*"
    ${doWhile} $R5 != ""
      ${if} $R5 != "."
      ${andIf} $R5 != ".."
      ${andIf} $R5 != "~wink-done"
        RMDir /r "${DIR}\$R5"
        Delete "${DIR}\$R5"
        ${if} ${FileExists} "${DIR}\$R5"
          StrCpy $R3 1
        ${endIf}
      ${endIf}
      FindNext $R4 $R5
    ${loop}
    FindClose $R4
    ${if} $R3 == 0
      RMDir /r "${DIR}"
    ${endIf}
  ${endIf}
  ClearErrors
  Pop $R5
  Pop $R4
  Pop $R3
!macroend

# Puts into $R8 the folder an update keeps the old version in: the one with our mark, else the first free name.
# Anything else with such a name belongs to the person.
!macro winkFindBackup
  StrCpy $R8 ""
  ${forEach} $R7 9 1 - 1
    StrCpy $R6 "$INSTDIR.wink-old"
    ${if} $R7 > 1
      StrCpy $R6 "$R6-$R7"
    ${endIf}
    ${if} ${FileExists} "$R6\~wink-done"
      !insertmacro winkClearOld "$R6"
    ${elseIf} ${FileExists} "$R6\~wink-old"
      StrCpy $R8 $R6
      ${exitFor}
    ${endIf}
    ${ifNot} ${FileExists} $R6
      StrCpy $R8 $R6
    ${endIf}
  ${next}
!macroend

# Puts into $0 the first of Wink's files that is missing or not as long as it was packed, else "".
!macro winkFindDamage
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $0 "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
  ClearErrors
  FileOpen $1 "$PLUGINSDIR\wink-files.txt" r
  ${ifNot} ${Errors}
    ${do}
      FileReadUTF16LE $1 $2
      ${if} $2 == ""
        StrCpy $0 ""
        ${exitDo}
      ${endIf}
      IntOp $3 $2 + 0
      StrCpy $0 $2 -1 10
      StrCpy $0 "$INSTDIR\$0"
      # A scanner can hold a good file for a moment.
      ${for} $5 1 5
        StrCpy $2 -1
        ClearErrors
        FileOpen $4 $0 r
        ${ifNot} ${Errors}
          FileSeek $4 0 END $2
          FileClose $4
        ${endIf}
        ${if} $2 == $3
          ${exitFor}
        ${endIf}
        Sleep 1000
      ${next}
      ${if} $2 != $3
        ${exitDo}
      ${endIf}
    ${loop}
    FileClose $1
  ${endIf}
  ClearErrors
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
!macroend

# The exe goes last: a backup that has it is still needed, also after this was cut off.
!macro winkRestoreOldInstall
  !insertmacro winkFindBackup
  ${if} ${FileExists} "$R8\~wink-old"
  ${andIf} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
    SetOutPath $TEMP
    CreateDirectory "$INSTDIR"
    ${for} $R5 1 5
      StrCpy $R4 0
      FindFirst $R2 $R3 "$R8\*"
      ${doWhile} $R3 != ""
        ${if} $R3 != "."
        ${andIf} $R3 != ".."
        ${andIf} $R3 != "~wink-old"
        ${andIf} $R3 != "${APP_EXECUTABLE_FILENAME}"
          RMDir /r "$INSTDIR\$R3"
          Delete "$INSTDIR\$R3"
          ClearErrors
          Rename "$R8\$R3" "$INSTDIR\$R3"
          ${if} ${Errors}
            StrCpy $R4 1
          ${endIf}
        ${endIf}
        FindNext $R2 $R3
      ${loop}
      FindClose $R2
      ${if} $R4 == 0
        Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ClearErrors
        Rename "$R8\${APP_EXECUTABLE_FILENAME}" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${ifNot} ${Errors}
          RMDir /r "$R8"
          StrCpy $R0 "old"
          ${exitFor}
        ${endIf}
      ${endIf}
      Sleep 1000
    ${next}
  ${endIf}
!macroend

# THERE is "old" when the old version never left. After Restart to update it opens again.
!macro winkGiveUp THERE
  StrCpy $R0 "${THERE}"
  !insertmacro winkRestoreOldInstall
  ${if} $R0 == "old"
  ${andIf} ${isUpdated}
    DeleteRegValue HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}"
    ${if} ${isForceRun}
      SetOutPath "$INSTDIR"
      Exec '"$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
    ${endIf}
  ${endIf}
  SetErrorLevel 2
  Quit
!macroend

!macro customUnInstallCheck
  ${if} ${Errors}
    Return
  ${endIf}
  ${if} $R0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "$(uninstallFailed): $R0" /SD IDOK
    !insertmacro winkGiveUp ""
  ${endIf}
!macroend

# The default finish hides setup before Windows has started the app, which can take a minute on a slow PC.
# A person's own install starts it here instead: setup goes when the app's window is there or its process has ended.
!macro winkStartThenClose
  ${ifNot} ${Silent}
  ${andIfNot} ${isUpdated}
    System::Call 'shell32::IsUserAnAdmin() i .r0'
    # An elevated setup would start the app elevated, so that one keeps the default finish.
    ${if} $0 == 0
      # SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC. Windows shows its own message when the start fails.
      System::Call '*(&i60) p .r0'
      System::Call '*$0(i 60, i 0x140, p $hwndparent, t "open", t "$launchLink", t "", t "", i 1)'
      System::Call 'shell32::ShellExecuteEx(t)(p r0) i .r1'
      System::Call '*$0(i, i, p, p, p, p, p, i, p, p, p, p, i, p, p .r2)'
      System::Free $0
      ${if} $1 == 0
        HideWindow
        SetErrorLevel 2
        Quit
      ${endIf}
      ${if} $2 != 0
        System::Call 'kernel32::GetProcessId(p r2) i .r3'
        System::Call 'user32::AllowSetForegroundWindow(i r3)'
        System::Call 'kernel32::GetTickCount() i .r6'
        ${do}
          StrCpy $4 0
          ${do}
            # Only the app's kind of window: a System call for every window on the PC takes seconds.
            FindWindow $4 "Chrome_WidgetWin_1" "" "" $4
            ${if} $4 == 0
              ${exitDo}
            ${endIf}
            System::Call 'user32::GetWindowThreadProcessId(p r4, *i .r5)'
            ${if} $5 == $3
              System::Call 'user32::IsWindowVisible(p r4) i .r5'
              ${if} $5 != 0
                ${exitDo}
              ${endIf}
            ${endIf}
          ${loop}
          ${if} $4 != 0
            System::Call 'user32::GetForegroundWindow() p .r5'
            ${if} $5 == $hwndparent
              System::Call 'user32::SetForegroundWindow(p r4)'
            ${endIf}
            ${exitDo}
          ${endIf}
          # 258 is WAIT_TIMEOUT: the app still runs.
          System::Call 'kernel32::WaitForSingleObject(p r2, i 50) i .r5'
          ${if} $5 != 258
            ${exitDo}
          ${endIf}
          # Stop waiting after 90 s so setup ends even if the app never shows a window.
          System::Call 'kernel32::GetTickCount() i .r7'
          IntOp $7 $7 - $6
          ${if} $7 >= 90000
            ${exitDo}
          ${endIf}
          System::Call 'user32::IsWindow(p $hwndparent) i .r5'
        ${loopWhile} $5 != 0
        System::Call 'kernel32::CloseHandle(p r2)'
      ${endIf}
      HideWindow
      !insertmacro quitSuccess
    ${endIf}
  ${endIf}
!macroend
!endif
!macro customInstall
!ifndef BUILD_UNINSTALLER
  ${do}
    !insertmacro winkFindDamage
    ${if} $0 == ""
      ${exitDo}
    ${endIf}
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(^FileError_NoIgnore)" /SD IDCANCEL IDRETRY winkExeRetry
    HideWindow
    !insertmacro winkCleanNewInstall
    !insertmacro winkGiveUp ""
    winkExeRetry:
  ${loop}
!endif
  DeleteRegValue HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}"
  !insertmacro winkUpdateTrace "ready" "unknown" 0
!ifndef BUILD_UNINSTALLER
  !insertmacro winkFindBackup
  ${if} ${FileExists} "$R8\~wink-old"
    !insertmacro winkClearOld "$R8"
  ${endIf}
  !insertmacro winkStartThenClose
!endif
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "${UPDATE_RUN_ONCE_KEY}" "${UPDATE_RUN_ONCE_NAME}"
  ${endIf}
!macroend

# The default check starts PowerShell up to three times, in the installer and again in the old uninstaller.
# Same steps and dialogs, but it reads process paths directly and stops only processes running from this install.
!macro winkFindInstallProcesses _KILL
  StrCpy $R0 1
  StrCpy $9 "$INSTDIR\"
  StrLen $7 $9
  System::Call 'kernel32::GetCurrentProcessId() i .r6'
  System::Alloc 16384
  Pop $8
  System::Call 'kernel32::K32EnumProcesses(p r8, i 16384, *i .r5) i .r0'
  ${if} $0 != 0
    IntOp $5 $5 / 4
    ${for} $4 1 $5
      IntOp $3 $4 - 1
      IntOp $3 $3 * 4
      IntPtrOp $3 $8 + $3
      System::Call '*$3(i .r3)'
      # PROCESS_QUERY_LIMITED_INFORMATION also opens elevated processes, so those still count as running.
      System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r3) p .r2'
      ${if} $3 != $6
      ${andIf} $2 != 0
        System::Call 'kernel32::QueryFullProcessImageNameW(p r2, i 0, w .r0, *i ${NSIS_MAX_STRLEN}) i .r1'
        StrCpy $0 $0 $7
        ${if} $1 != 0
        ${andIf} $0 == $9
          StrCpy $R0 0
          !if ${_KILL} == 1
            System::Call 'kernel32::OpenProcess(i 1, i 0, i r3) p .r1'
            ${if} $1 != 0
              System::Call 'kernel32::TerminateProcess(p r1, i 1)'
              System::Call 'kernel32::CloseHandle(p r1)'
            ${endIf}
          !endif
        ${endIf}
      ${endIf}
      ${if} $2 != 0
        System::Call 'kernel32::CloseHandle(p r2)'
      ${endIf}
    ${next}
  ${endIf}
  System::Free $8
!macroend

!macro customCheckAppRunning
!ifndef BUILD_UNINSTALLER
  !include "${BUILD_RESOURCES_DIR}\extract-by-move.nsh"
  Push $R2
  Push $R3
  StrCpy $R3 0
  !insertmacro winkUpdateTrace "check-begin" "unknown" 0
!endif
  Push $5
  Push $6
  Push $7
  Push $8
  Push $9
  ${if} ${isUpdated}
    Sleep 300
  ${endIf}
  !insertmacro winkFindInstallProcesses 0
!ifndef BUILD_UNINSTALLER
  StrCpy $R2 $R0
!endif
  ${if} $R0 == 0
    ${if} ${isUpdated}
      Sleep 1000
    ${else}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK +2
      Quit
    ${endIf}
    DetailPrint "$(appClosing)"
    !insertmacro winkFindInstallProcesses 1
    Sleep 300
    StrCpy $R1 0
    ${do}
      IntOp $R1 $R1 + 1
!ifndef BUILD_UNINSTALLER
      IntOp $R3 $R3 + 1
!endif
      !insertmacro winkFindInstallProcesses 0
      ${if} $R0 != 0
        ${exitDo}
      ${endIf}
      Sleep 1000
      !insertmacro winkFindInstallProcesses 1
      !insertmacro winkFindInstallProcesses 0
      ${if} $R0 != 0
        ${exitDo}
      ${endIf}
      DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
      Sleep 2000
      ${if} $R1 > 1
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY +2
        Quit
      ${endIf}
    ${loop}
  ${endIf}
  Pop $9
  Pop $8
  Pop $7
  Pop $6
  Pop $5
!ifndef BUILD_UNINSTALLER
  !insertmacro winkSaveOldInstall
  !insertmacro winkUpdateTrace "check-end" "$R2" "$R3"
  Pop $R3
  Pop $R2
!endif
!macroend
