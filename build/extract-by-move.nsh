# electron-builder unpacks to a temp folder, copies all 600 MB to the program folder and deletes the first copy.
# A person's first install moves them instead. The rest is electron-builder's own macro, line for line.
!macroundef extractUsing7za
!macro extractUsing7za FILE
  Push $OUTDIR
  CreateDirectory "$PLUGINSDIR\7z-out"
  ClearErrors
  SetOutPath "$PLUGINSDIR\7z-out"
  Nsis7z::Extract "${FILE}"
  Pop $R0
  SetOutPath $R0

  # winkMove
  Push $R2
  Push $R3
  ${ifNot} ${Silent}
  ${andIfNot} ${isUpdated}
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
  ${endIf}
  Pop $R3
  Pop $R2
  ClearErrors
  # What could not be moved, from another drive or held by a scanner, is copied as before.
  IfFileExists "$PLUGINSDIR\7z-out\*.*" 0 DoneExtract7za
  # winkMoveEnd

  # Retry counter
  StrCpy $R1 0

  LoopExtract7za:
    IntOp $R1 $R1 + 1

    # Attempt to copy files in atomic way
    CopyFiles /SILENT "$PLUGINSDIR\7z-out\*" $OUTDIR
    IfErrors 0 DoneExtract7za

    DetailPrint `Can't modify "${PRODUCT_NAME}"'s files.`
    ${if} $R1 < 5
      # Try copying a few times before asking for a user action.
      Goto RetryExtract7za
    ${else}
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDRETRY IDCANCEL AbortExtract7za
    ${endIf}

    # As an absolutely last resort after a few automatic attempts and user
    # intervention - we will just overwrite everything with `Nsis7z::Extract`
    # even though it is not atomic and will ignore errors.

    # Clear the temporary folder first to make sure we don't use twice as
    # much disk space.
    RMDir /r "$PLUGINSDIR\7z-out"

    Nsis7z::Extract "${FILE}"
    Goto DoneExtract7za

  AbortExtract7za:
    Quit

  RetryExtract7za:
    Sleep 1000
    Goto LoopExtract7za

  DoneExtract7za:
!macroend
