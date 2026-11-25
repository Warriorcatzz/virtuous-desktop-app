!macro customUnInstall
  ; Match Electron's explicit login-item name; upgrades must preserve the preference.
  ${ifNot} ${isUpdated}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "dk.virtuous.companion"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "dk.virtuous.companion"
  ${endIf}
!macroend
