# electron-builder unpacks to a temp folder, copies all 600 MB to the program folder and deletes the first copy.
# Non-elevated installs and updates move them instead. The rest is electron-builder's own macro, line for line.
!macro winkSaveOldInstall
  ${if} ${isUpdated}
  ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    !insertmacro winkFindBackup
    # A backup with the exe is from an update that was cut off, and only takes in what is still missing.
    ${ifNot} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
      ${if} ${FileExists} "$R8\~wink-old"
        !insertmacro winkClearOld "$R8"
        !insertmacro winkFindBackup
      ${endIf}
      # Fails when something has that name, unlike CreateDirectory.
      System::Call 'kernel32::CreateDirectoryW(w R8, p 0) i .R4'
      ${if} $R4 != 0
        FileOpen $R2 "$R8\~wink-old" w
        FileClose $R2
        # Both stay in place as well, so old-uninstaller runs and keeps shortcuts. A disk without hard links gets a copy.
        !ifdef UNINSTALL_FILENAME
          !insertmacro winkLinkOld "${UNINSTALL_FILENAME}"
        !endif
        !insertmacro winkLinkOld "${APP_EXECUTABLE_FILENAME}"
      ${endIf}
    ${endIf}
    ${ifNot} ${FileExists} "$R8\~wink-old"
    ${orIfNot} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
      !insertmacro winkGiveUp "old"
    ${endIf}
    StrCpy $R4 ""
    ClearErrors
    FileOpen $R2 "$R8\~wink-old" r
    ${ifNot} ${Errors}
      FileRead $R2 $R4
      FileClose $R2
    ${endIf}
    # A finished backup already holds the old app; anything in $INSTDIR now is from a cut-off new one.
    ${if} $R4 != "1"
      ${for} $R5 1 5
        StrCpy $R4 0
        FindFirst $R2 $R3 "$INSTDIR\*"
        ${doWhile} $R3 != ""
          ${ifNot} ${FileExists} "$R8\$R3"
            ClearErrors
            Rename "$INSTDIR\$R3" "$R8\$R3"
            ${if} ${Errors}
              StrCpy $R4 1
            ${endIf}
          ${endIf}
          FindNext $R2 $R3
        ${loop}
        FindClose $R2
        ${if} $R4 == 0
          ${exitFor}
        ${endIf}
        Sleep 1000
      ${next}
      ${if} $R4 != 0
        !insertmacro winkGiveUp ""
      ${endIf}
      FileOpen $R2 "$R8\~wink-old" w
      FileWrite $R2 "1"
      FileClose $R2
    ${endIf}
    ClearErrors
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
  ${endIf}
!macroend

!macro winkCleanNewInstall
  Push $R2
  Push $R4
  !insertmacro winkFindBackup
  ${if} ${FileExists} "$R8\~wink-old"
  ${andIf} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
    StrCpy $R4 ""
    ClearErrors
    FileOpen $R2 "$R8\~wink-old" r
    ${ifNot} ${Errors}
      FileRead $R2 $R4
      FileClose $R2
    ${endIf}
    ${if} $R4 == "1"
      SetOutPath $TEMP
      ${for} $R2 1 5
        RMDir /r "$INSTDIR"
        ${ifNot} ${FileExists} "$INSTDIR"
          ${exitFor}
        ${endIf}
        Sleep 1000
      ${next}
      # Clear the mark before files move back so a cut-off restore will not wipe restored old files.
      FileOpen $R2 "$R8\~wink-old" w
      FileClose $R2
    ${endIf}
  ${endIf}
  ClearErrors
  Pop $R4
  Pop $R2
!macroend

!macro winkLinkOld NAME
  StrCpy $R2 "$R8\${NAME}"
  StrCpy $R3 "$INSTDIR\${NAME}"
  System::Call 'kernel32::CreateHardLinkW(w R2, w R3, p 0) i .R4'
  ${if} $R4 == 0
    CopyFiles /SILENT "$R3" "$R2.part"
    Rename "$R2.part" "$R2"
  ${endIf}
!macroend

!macroundef extractUsing7za
!macro extractUsing7za FILE
  !tempfile WINK_FILES
  !system `node "${BUILD_RESOURCES_DIR}\list-files.mjs" "${APP_64}" "${WINK_FILES}"` = 0
  File "/oname=$PLUGINSDIR\wink-files.txt" "${WINK_FILES}"
  !delfile "${WINK_FILES}"

  Extract7zaStart:
  !insertmacro winkFindBackup
  ${if} ${FileExists} "$R8\${APP_EXECUTABLE_FILENAME}"
    # What is left of these is linked to the backup, and writing into it would change both.
    Delete "$OUTDIR\${APP_EXECUTABLE_FILENAME}"
    !ifdef UNINSTALL_FILENAME
      Delete "$OUTDIR\${UNINSTALL_FILENAME}"
    !endif
  ${endIf}
  Push $OUTDIR
  RMDir /r "$PLUGINSDIR\7z-out"
  CreateDirectory "$PLUGINSDIR\7z-out"
  ClearErrors
  SetOutPath "$PLUGINSDIR\7z-out"
  Nsis7z::Extract "${FILE}"
  Pop $R0
  SetOutPath $R0
  ${ifNot} ${FileExists} "$PLUGINSDIR\7z-out\${APP_EXECUTABLE_FILENAME}"
    Goto AskExtract7za
  ${endIf}

  # winkMove
  Push $R2
  Push $R3
  # An elevated setup's temp folder is closed to everyone else, and moved files would stay so.
  System::Call 'shell32::IsUserAnAdmin() i .R2'
  ${if} $R2 == 0
    FindFirst $R2 $R3 "$PLUGINSDIR\7z-out\*"
    ${doWhile} $R3 != ""
      ${if} $R3 != "."
      ${andIf} $R3 != ".."
        Rename "$PLUGINSDIR\7z-out\$R3" "$OUTDIR\$R3"
      ${endIf}
      FindNext $R2 $R3
    ${loop}
    FindClose $R2
    RMDir "$PLUGINSDIR\7z-out"
  ${endIf}
  Pop $R3
  Pop $R2
  ClearErrors
  # What could not be moved, from another drive or held by a scanner, is copied as before.
  IfFileExists "$PLUGINSDIR\7z-out\*.*" 0 VerifyExtract7za
  # winkMoveEnd

  # Retry counter
  StrCpy $R1 0

  LoopExtract7za:
    IntOp $R1 $R1 + 1

    # Attempt to copy files in atomic way
    CopyFiles /SILENT "$PLUGINSDIR\7z-out\*" "$OUTDIR"
    IfErrors 0 VerifyExtract7za

    DetailPrint `Can't modify "${PRODUCT_NAME}"'s files.`
    ${if} $R1 < 5
      # Try copying a few times before asking for a user action.
      Goto RetryExtract7za
    ${endIf}

  AskExtract7za:
    Push $0
    StrCpy $0 "$OUTDIR\${APP_EXECUTABLE_FILENAME}"
  AskFile7za:
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(^FileError_NoIgnore)" /SD IDCANCEL IDRETRY RetryFresh7za
    Pop $0
    Goto AbortExtract7za

  RetryFresh7za:
    Pop $0
    Goto Extract7zaStart

  VerifyExtract7za:
    # A scanner can take a file after it was unpacked, and copying can leave one short.
    Push $0
    !insertmacro winkFindDamage
    ${if} $0 != ""
      Goto AskFile7za
    ${endIf}
    Pop $0
    RMDir /r "$PLUGINSDIR\7z-out"
    Goto DoneExtract7za

  AbortExtract7za:
    RMDir /r "$PLUGINSDIR\7z-out"
    !insertmacro winkCleanNewInstall
    !insertmacro winkGiveUp ""

  RetryExtract7za:
    Sleep 1000
    Goto LoopExtract7za

  DoneExtract7za:
!macroend
