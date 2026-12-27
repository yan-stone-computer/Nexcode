!include "nsDialogs.nsh"
!include "FileFunc.nsh"

; electron-builder's default check treats every process under $INSTDIR as the app.
; During an upgrade that includes the installer/uninstaller itself, causing a false
; "cannot be closed" loop. Match only the two real application image names instead.
!ifndef APP_WEB_EXECUTABLE_FILENAME
  !define APP_WEB_EXECUTABLE_FILENAME "${PRODUCT_FILENAME} Web.exe"
!endif

!macro customCheckAppRunning
  ; ExecWait avoids nsExec pipe deadlocks when taskkill writes a localized result.
  ExecWait `"$SYSDIR\taskkill.exe" /T /F /IM "${APP_EXECUTABLE_FILENAME}"` $R0
  ExecWait `"$SYSDIR\taskkill.exe" /T /F /IM "${APP_WEB_EXECUTABLE_FILENAME}"` $R0
  Sleep 300

  ; Legacy builds shipped an uninstaller with the false-positive loop above.
  ; Skip the old uninstaller and let this installer overwrite the app files and
  ; rebuild the uninstall entry. User data lives outside the install directory.
  ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${If} $R1 != ""
    DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
  ${EndIf}
  ReadRegStr $R1 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
  ${If} $R1 != ""
    DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
  ${EndIf}
!macroend

!ifndef BUILD_UNINSTALLER
  Var WorkspaceRootValue
  Var WorkspaceRootField
!endif

; 安装版的两个额外入口。
;
; 桌面壳的 main.cjs 认 exe 文件名：名字里带 web 就走浏览器模式。所以安装完之后
; 在安装目录里再放一个「NexCode Web.exe」，用户就有两个图标可用：
;   桌面模式   —— 自己的窗口，关窗即收服务
;   浏览器模式 —— 起服务后交给系统默认浏览器，服务留在后台
;
; 为什么不在打包时就把这个文件放进去：NSIS 会把硬链接当成两个独立文件压进安装包，
; exe 本体 246MB，安装包会白白翻倍。装完之后用 mklink 创建，既不占空间也不占安装包。
;
; mklink /H 是硬链接，**不需要管理员权限**（需要管理员的是符号链接 /D）。

!macro loadNexCodeWorkspace
  ReadINIStr $WorkspaceRootValue "$APPDATA\nexcorework\settings.ini" "workspace" "root"
  ; 旧版可能留下 D:\ 这类盘符根目录，安装时直接迁移到子目录，避免对话把整个磁盘当工作区。
  ${If} $WorkspaceRootValue == "C:\"
    StrCpy $WorkspaceRootValue ""
  ${EndIf}
  ${If} $WorkspaceRootValue == "D:\"
    StrCpy $WorkspaceRootValue ""
  ${EndIf}
  ${If} $WorkspaceRootValue == "E:\"
    StrCpy $WorkspaceRootValue ""
  ${EndIf}
  ${If} $WorkspaceRootValue == ""
    StrCpy $WorkspaceRootValue "D:\NexCode\Workspaces"
    ${IfNot} ${FileExists} "D:\*.*"
      StrCpy $WorkspaceRootValue "$LOCALAPPDATA\NexCode\Workspaces"
    ${EndIf}
  ${EndIf}
!macroend

!macro customPageAfterChangeDir
Function NexCodeBrowseWorkspace
  ${NSD_GetText} $WorkspaceRootField $0
  nsDialogs::SelectFolderDialog "选择 NexCode 工作区" "$0"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $WorkspaceRootField "$0"
  ${EndIf}
FunctionEnd

Function NexCodeWorkspacePage
  !insertmacro MUI_HEADER_TEXT "NexCode 工作区" "选择任务文件和产物的保存位置"
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${If} $WorkspaceRootValue == ""
    !insertmacro loadNexCodeWorkspace
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 23u "这是任务文件的保存位置，与 NexCode 程序的安装位置独立。"
  Pop $0
  ${NSD_CreateText} 0 29u 78% 13u "$WorkspaceRootValue"
  Pop $WorkspaceRootField
  ${NSD_CreateButton} 81% 28u 19% 15u "浏览..."
  Pop $0
  ${NSD_OnClick} $0 NexCodeBrowseWorkspace
  nsDialogs::Show
FunctionEnd

Function NexCodeWorkspaceLeave
  ${NSD_GetText} $WorkspaceRootField $0
  ${GetRoot} "$0" $1
  ${If} $1 == ""
  ${OrIf} $0 == $1
  ${OrIf} $0 == "$1\"
    MessageBox MB_OK|MB_ICONEXCLAMATION "请选择 NexCode 工作区的完整子目录，例如 D:\NexCode\Workspaces。"
    Abort
  ${EndIf}
  StrCpy $WorkspaceRootValue "$0"
FunctionEnd
  Page custom NexCodeWorkspacePage NexCodeWorkspaceLeave
!macroend

!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customInstall
  ${If} $WorkspaceRootValue == ""
    !insertmacro loadNexCodeWorkspace
  ${EndIf}
  CreateDirectory "$WorkspaceRootValue"
  CreateDirectory "$APPDATA\nexcorework"
  WriteINIStr "$APPDATA\nexcorework\settings.ini" "workspace" "root" "$WorkspaceRootValue"

  ; 重装时可能已经存在，先清掉，否则 mklink 会报「文件已存在」。
  Delete "$INSTDIR\NexCode Web.exe"
  nsExec::ExecToLog 'cmd /c mklink /H "$INSTDIR\NexCode Web.exe" "$INSTDIR\NexCode.exe"'

  ; 所有 Windows 入口都直接引用带品牌资源的 EXE，避免旧快捷方式继续缓存 Electron 图标。
  CreateShortCut "$DESKTOP\NexCode.lnk" "$INSTDIR\NexCode.exe" "" "$INSTDIR\NexCode.exe" 0
  CreateShortCut "$SMPROGRAMS\NexCode.lnk" "$INSTDIR\NexCode.exe" "" "$INSTDIR\NexCode.exe" 0
  CreateShortCut "$DESKTOP\NexCode 浏览器版.lnk" "$INSTDIR\NexCode Web.exe" "" "$INSTDIR\NexCode Web.exe" 0
  CreateShortCut "$SMPROGRAMS\NexCode 浏览器版.lnk" "$INSTDIR\NexCode Web.exe" "" "$INSTDIR\NexCode Web.exe" 0
!macroend

!macro customUnInstall
  ; 删硬链接不影响原文件，两条链接都删掉数据才真正消失，所以这里必须显式删。
  Delete "$DESKTOP\NexCode 浏览器版.lnk"
  Delete "$SMPROGRAMS\NexCode 浏览器版.lnk"
  Delete "$INSTDIR\NexCode Web.exe"
!macroend
