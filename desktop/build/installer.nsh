; RokBot Desktop — Embedded 60fps Electron Orbital Installer & Uninstaller Launcher
; Interactive mode: extracts stage payload once (NSIS datablock deduplication -> ~0 MB overhead)
; and launches our frameless animated Electron Orbital Setup Wizard (`RokBot.exe --rokbot-setup`).
; Silent/auto-update mode (`/S` / `--updated`): runs native NSIS upgrade directly into existing dir.

ManifestDPIAware true

!include "nsDialogs.nsh"
!include "LogicLib.nsh"
!include "WinMessages.nsh"

!ifndef BUILD_UNINSTALLER
  InstallDir "$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"
!endif

!macro customHeader
  SetFont /LANG=${LANG_SIMPCHINESE} "Microsoft YaHei UI" 9
  SetFont /LANG=${LANG_ENGLISH} "Segoe UI" 9
!macroend

!ifndef MUI_BGCOLOR
  !define MUI_BGCOLOR "FCFCFC"
!endif
!ifndef MUI_TEXTCOLOR
  !define MUI_TEXTCOLOR "0F172A"
!endif
!ifndef MUI_HEADERIMAGE
  !define MUI_HEADERIMAGE
!endif
!ifndef MUI_HEADERIMAGE_RIGHT
  !define MUI_HEADERIMAGE_RIGHT
!endif
!ifndef MUI_HEADERIMAGE_BITMAP
  !define MUI_HEADERIMAGE_BITMAP "${BUILD_RESOURCES_DIR}\installerHeader.bmp"
!endif
!ifndef MUI_WELCOMEFINISHPAGE_BITMAP
  !define MUI_WELCOMEFINISHPAGE_BITMAP "${BUILD_RESOURCES_DIR}\installerSidebar.bmp"
!endif
!ifndef MUI_UNWELCOMEFINISHPAGE_BITMAP
  !define MUI_UNWELCOMEFINISHPAGE_BITMAP "${BUILD_RESOURCES_DIR}\uninstallerSidebar.bmp"
!endif
!ifndef MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH
  !define MUI_WELCOMEFINISHPAGE_BITMAP_STRETCH "AspectFitHeight"
!endif
!ifndef MUI_UNWELCOMEFINISHPAGE_BITMAP_STRETCH
  !define MUI_UNWELCOMEFINISHPAGE_BITMAP_STRETCH "AspectFitHeight"
!endif
!ifndef MUI_ABORTWARNING
  !define MUI_ABORTWARNING
!endif

!ifndef BUILD_UNINSTALLER
  Var rbCreateDesktop
  Var rbCreateStartMenu
  Var rbAutoStart
  Var rbRegisterProtocol
  Var rbPrevDir
!else
  Var rbUnCleanData
!endif

!macro preInit
  !ifndef BUILD_UNINSTALLER
    StrCpy $rbCreateDesktop "1"
    StrCpy $rbCreateStartMenu "1"
    StrCpy $rbAutoStart "0"
    StrCpy $rbRegisterProtocol "1"
  !else
    StrCpy $rbUnCleanData "0"
  !endif
!macroend

!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customInit
  !ifndef BUILD_UNINSTALLER
    ; Restore existing install dir from Registry for silent /S and --updated upgrades
    ReadRegStr $rbPrevDir HKCU "Software\${APP_GUID}" "InstallLocation"
    ${If} $rbPrevDir == ""
      ReadRegStr $rbPrevDir HKLM "Software\${APP_GUID}" "InstallLocation"
    ${EndIf}
    ${If} $rbPrevDir == ""
      ReadRegStr $rbPrevDir HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}" "InstallLocation"
    ${EndIf}
    ${If} $rbPrevDir != ""
      StrCpy $INSTDIR $rbPrevDir
    ${EndIf}

    ; Interactive install: extract once and launch frameless 60fps Electron Orbital Setup Wizard.
    ; NOTE: Uses built-in Banner.dll (supports hwndParent==NULL in .onInit), NOT SpiderBanner.dll
    ; which creates a WS_CHILD dialog and deadlocks inside Function .onInit.
    ${IfNot} ${Silent}
    ${AndIfNot} ${isUpdated}
      InitPluginsDir
      Banner::show /set 76 "RokBot 安装程序" "正在准备 RokBot 安装向导，请稍候…"

      !ifdef COMPRESS
        SetCompress off
      !endif
      File /oname=$PLUGINSDIR\app-64.7z "${APP_64}"
      !ifdef COMPRESS
        SetCompress "${COMPRESS}"
      !endif

      CreateDirectory "$PLUGINSDIR\stage"
      Push $OUTDIR
      SetOutPath "$PLUGINSDIR\stage"
      ClearErrors
      Nsis7z::Extract "$PLUGINSDIR\app-64.7z"
      Pop $R0
      SetOutPath $R0
      Delete "$PLUGINSDIR\app-64.7z"
      Banner::destroy

      ${If} ${FileExists} "$PLUGINSDIR\stage\RokBot.exe"
        ClearErrors
        ExecWait '"$PLUGINSDIR\stage\RokBot.exe" --rokbot-setup --stage-dir="$PLUGINSDIR\stage" --app-guid="${APP_GUID}" --setup-version="${VERSION}" --default-dir="$LOCALAPPDATA\Programs\${PRODUCT_FILENAME}"' $R9
        SetOutPath "$TEMP"
        RMDir /r "$PLUGINSDIR\stage"
        ${IfNot} ${Errors}
        ${AndIf} $R9 == 0
          SetErrorLevel 0
          Quit
        ${EndIf}
      ${Else}
        SetOutPath "$TEMP"
        RMDir /r "$PLUGINSDIR\stage"
      ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro customInstall
  ${If} $rbCreateDesktop != "1"
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${EndIf}

  ${If} $rbCreateStartMenu != "1"
    Delete "$SMPROGRAMS\${SHORTCUT_NAME}.lnk"
    !ifdef MENU_FILENAME
      Delete "$SMPROGRAMS\${MENU_FILENAME}\${SHORTCUT_NAME}.lnk"
    !endif
  ${EndIf}

  ${If} $rbAutoStart == "1"
    WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "RokBotDesktop" '"$appExe"'
  ${Else}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "RokBotDesktop"
  ${EndIf}

  ${If} $rbRegisterProtocol == "1"
    WriteRegStr HKCU "Software\Classes\rokbot-local" "" "URL:RokBot Local Protocol"
    WriteRegStr HKCU "Software\Classes\rokbot-local" "URL Protocol" ""
    WriteRegStr HKCU "Software\Classes\rokbot-local\DefaultIcon" "" '"$appExe",0'
    WriteRegStr HKCU "Software\Classes\rokbot-local\shell\open\command" "" '"$appExe" "%1"'
    WriteRegStr HKCU "Software\Classes\rokbot" "" "URL:RokBot Protocol"
    WriteRegStr HKCU "Software\Classes\rokbot" "URL Protocol" ""
    WriteRegStr HKCU "Software\Classes\rokbot\DefaultIcon" "" '"$appExe",0'
    WriteRegStr HKCU "Software\Classes\rokbot\shell\open\command" "" '"$appExe" "%1"'
  ${EndIf}

  ; Route Windows "Uninstall Apps" directly to our frameless Orbital Uninstaller UI.
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}" "UninstallString" '"$appExe" --rokbot-uninstall'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_GUID}" "QuietUninstallString" '"$appExe" --rokbot-uninstall --silent'
!macroend

!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "RokBotDesktop"
  DeleteRegKey HKCU "Software\Classes\rokbot-local"
  DeleteRegKey HKCU "Software\Classes\rokbot"
  ${If} $rbUnCleanData == "1"
    RMDir /r "$APPDATA\RokBotDesktop"
  ${EndIf}
!macroend
