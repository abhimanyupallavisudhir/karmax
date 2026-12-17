; tavya's NSIS installer (Windows; electron-builder includes this). tavya in File Explorer runs a provider process,
; resources\tavya-files.exe, which holds its own file open: an update stops it first (the app starts it again), and
; uninstalling takes every project out of File Explorer (edits not yet in tavya are kept in "tavya (kept edits)").
!macro customInit
  IfFileExists "$INSTDIR\resources\tavya-files.exe" 0 +3
    nsExec::Exec '"$INSTDIR\resources\tavya-files.exe" quit'
    Sleep 1500
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    IfFileExists "$INSTDIR\resources\tavya-files.exe" 0 +2
      nsExec::Exec '"$INSTDIR\resources\tavya-files.exe" uninstall'
  ${else}
    IfFileExists "$INSTDIR\resources\tavya-files.exe" 0 +3
      nsExec::Exec '"$INSTDIR\resources\tavya-files.exe" quit'
      Sleep 1500
  ${endIf}
!macroend
