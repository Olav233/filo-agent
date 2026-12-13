; Update only links to this installation, preserving arguments, identity and user settings.
!macro FiloSetShortcutIcon link
  !insertmacro IsShortcutTarget "${link}" "$INSTDIR\${MAINBINARYNAME}.exe"
  Pop $3
  ${If} $3 = 1
    !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
    ${If} $0 P<> 0
      ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}",.r1)'
      ${If} $1 P<> 0
        ${IPersistFile::Load} $1 '("${link}",${STGM_READWRITE})i.r2'
        ${If} $2 = 0
          ${IShellLink::SetIconLocation} $0 '(w "$INSTDIR\filo-launcher-rounded.ico",0)i.r2'
          ${If} $2 = 0
            ${IPersistFile::Save} $1 '("${link}",1)'
            System::Call 'shell32::SHChangeNotify(i 0x2000,i 5,w "${link}",p 0)'
          ${EndIf}
        ${EndIf}
        ${IUnknown::Release} $1 ""
      ${EndIf}
      ${IUnknown::Release} $0 ""
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro FiloSetShortcutIcon "$DESKTOP\${PRODUCTNAME}.lnk"
  !insertmacro FiloSetShortcutIcon "$SMPROGRAMS\${PRODUCTNAME}.lnk"
!macroend

; The interactive finish page creates the desktop link after POSTINSTALL.
!macro NSIS_HOOK_PREFINISHPAGE
  !undef MUI_FINISHPAGE_SHOWREADME_FUNCTION
  !define MUI_FINISHPAGE_SHOWREADME_FUNCTION FiloCreateDesktopShortcut
  Function FiloCreateDesktopShortcut
    Call CreateOrUpdateDesktopShortcut
    !insertmacro FiloSetShortcutIcon "$DESKTOP\${PRODUCTNAME}.lnk"
  FunctionEnd
!macroend
