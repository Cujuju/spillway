
; Keep the installed version as the seed for partial updates.
; Note: cli-proxy-api.exe runs staged from %APPDATA%\Spillway\proxy\runtime\<sha256>\
; (outside $INSTDIR), so electron-builder's default CHECK_APP_RUNNING ($INSTDIR prefix / Spillway.exe)
; and un.atomicRMDir ($INSTDIR only) leave a handed-off proxy running uninterrupted across --updated /S.
!macro customInstall
  CopyFiles /SILENT "$EXEPATH" "$INSTDIR\update-seed.bin"
!macroend
