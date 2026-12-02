//go:build windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"unsafe"
)

var (
	gdi32                = syscall.NewLazyDLL("gdi32.dll")
	shell32              = syscall.NewLazyDLL("shell32.dll")
	ole32                = syscall.NewLazyDLL("ole32.dll")
	comctl32             = syscall.NewLazyDLL("comctl32.dll")
	uxtheme              = syscall.NewLazyDLL("uxtheme.dll")
	registerClassExW     = user32.NewProc("RegisterClassExW")
	defWindowProcW       = user32.NewProc("DefWindowProcW")
	getMessageW          = user32.NewProc("GetMessageW")
	postMessageW         = user32.NewProc("PostMessageW")
	sendMessageW         = user32.NewProc("SendMessageW")
	postQuitMessage      = user32.NewProc("PostQuitMessage")
	isDialogMessageW     = user32.NewProc("IsDialogMessageW")
	enableWindow         = user32.NewProc("EnableWindow")
	getWindowTextLengthW = user32.NewProc("GetWindowTextLengthW")
	getWindowTextW       = user32.NewProc("GetWindowTextW")
	getDlgItem           = user32.NewProc("GetDlgItem")
	getSystemMenu        = user32.NewProc("GetSystemMenu")
	enableMenuItem       = user32.NewProc("EnableMenuItem")
	loadCursorW          = user32.NewProc("LoadCursorW")
	loadIconW            = user32.NewProc("LoadIconW")
	getSysColor          = user32.NewProc("GetSysColor")
	getSysColorBrush     = user32.NewProc("GetSysColorBrush")
	setProcessDPIAware   = user32.NewProc("SetProcessDPIAware")
	redrawWindow         = user32.NewProc("RedrawWindow")
	showWindow           = user32.NewProc("ShowWindow")
	getDC                = user32.NewProc("GetDC")
	releaseDC            = user32.NewProc("ReleaseDC")
	getDeviceCaps        = gdi32.NewProc("GetDeviceCaps")
	createFontW          = gdi32.NewProc("CreateFontW")
	deleteObject         = gdi32.NewProc("DeleteObject")
	setBkMode            = gdi32.NewProc("SetBkMode")
	setTextColor         = gdi32.NewProc("SetTextColor")
	getModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
	mulDiv               = kernel32.NewProc("MulDiv")
	initCommonControlsEx = comctl32.NewProc("InitCommonControlsEx")
	setWindowTheme       = uxtheme.NewProc("SetWindowTheme")
	shBrowseForFolderW   = shell32.NewProc("SHBrowseForFolderW")
	shGetPathFromIDListW = shell32.NewProc("SHGetPathFromIDListW")
	coInitializeEx       = ole32.NewProc("CoInitializeEx")
	coUninitialize       = ole32.NewProc("CoUninitialize")
	coTaskMemFree        = ole32.NewProc("CoTaskMemFree")
	ellipse              = gdi32.NewProc("Ellipse")
	roundRect            = gdi32.NewProc("RoundRect")
	getStockObject       = gdi32.NewProc("GetStockObject")
	nullBrush            = 5
)

const (
	wmDestroy        = 0x0002
	wmClose          = 0x0010
	wmSetFont        = 0x0030
	wmCommand        = 0x0111
	wmCtlColorEdit   = 0x0133
	wmCtlColorBtn    = 0x0135
	wmCtlColorStatic = 0x0138
	wmDrawItem       = 0x002B
	wmApp            = 0x8000
	wmSetProgress    = wmApp + 1
	wmInstallDone    = wmApp + 2
	wmProgressText   = wmApp + 3
	wmCloseProgress  = wmApp + 4
	wmSetPhase       = wmApp + 5

	scClose          = 0xF060
	mfByCommand      = 0x0000
	mfGrayed         = 0x0001
	mfEnabled        = 0x0000
	bnClicked        = 0
	bmGetCheck       = 0x00F0
	bmSetCheck       = 0x00F1
	bstChecked       = 1
	emSetLimitText   = 0x00C5
	wsOverlapped     = 0x00000000
	wsCaption        = 0x00C00000
	wsSysMenu        = 0x00080000
	wsMinimizeBox    = 0x00020000
	wsChild          = 0x40000000
	wsVisible        = 0x10000000
	wsTabStop        = 0x00010000
	wsBorder         = 0x00800000
	wsExClientEdge   = 0x0200
	esAutoHScroll    = 0x0080
	ssLeft           = 0x0000
	ssNoPrefix       = 0x0080
	bsPushButton     = 0x0000
	bsDefPushButton  = 0x0001
	bsAutoCheckBox   = 0x0003
	bsOwnerDraw      = 0x0000000B
	colorBtnFace     = 15
	colorWindowText  = 8
	transparentMode  = 1
	logPixelsY       = 90
	idcArrow         = 32512
	idiApplication   = 32512
	bffmInitialized  = 1
	bffmSetSelection = 0x0400 + 103
	bifReturnOnlyFs  = 0x0001
	bifEditBox       = 0x0010
	bifNewDialog     = 0x0040

	idOk          = 1
	idCancel      = 2
	idPathEdit    = 101
	idBrowseBtn   = 102
	idDesktopChk  = 103
	idStatusLbl   = 104
	idProgressBar = 105
	idLaunchChk   = 106
	idPhaseLbl    = 107
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     syscall.Handle
	hIcon         syscall.Handle
	hCursor       syscall.Handle
	hbrBackground syscall.Handle
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       syscall.Handle
}

type winMsg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	ptX     int32
	ptY     int32
}

type initCommonControlsExStruct struct {
	dwSize uint32
	dwICC  uint32
}

type browseInfoW struct {
	hwndOwner      uintptr
	pidlRoot       uintptr
	pszDisplayName *uint16
	lpszTitle      *uint16
	ulFlags        uint32
	lpfn           uintptr
	lParam         uintptr
	iImage         int32
}

func initGUI() int32 {
	setProcessDPIAware.Call()
	icc := initCommonControlsExStruct{dwSize: uint32(unsafe.Sizeof(initCommonControlsExStruct{})), dwICC: 0x20}
	initCommonControlsEx.Call(uintptr(unsafe.Pointer(&icc)))
	hdc, _, _ := getDC.Call(0)
	dpi := int32(96)
	if hdc != 0 {
		v, _, _ := getDeviceCaps.Call(hdc, logPixelsY)
		if v >= 96 {
			dpi = int32(v)
		}
		releaseDC.Call(0, hdc)
	}
	return dpi
}

func createGUIFont(dpi int32, pt int32, weight int32) uintptr {
	height, _, _ := mulDiv.Call(uintptr(-pt), uintptr(dpi), 72)
	faceName := "Segoe UI"
	if chinese {
		faceName = "Microsoft YaHei UI"
	}
	face, _ := syscall.UTF16PtrFromString(faceName)
	font, _, _ := createFontW.Call(
		height, 0, 0, 0, uintptr(weight), 0, 0, 0,
		1, 0, 0, 5, 0, uintptr(unsafe.Pointer(face)),
	)
	return font
}

func createControl(exStyle uintptr, className, title string, style uintptr, x, y, w, h int32, parent, id, hInstance, font uintptr) uintptr {
	cls, _ := syscall.UTF16PtrFromString(className)
	txt, _ := syscall.UTF16PtrFromString(title)
	hwnd, _, _ := createWindow.Call(
		exStyle,
		uintptr(unsafe.Pointer(cls)),
		uintptr(unsafe.Pointer(txt)),
		style,
		uintptr(x), uintptr(y), uintptr(w), uintptr(h),
		parent, id, hInstance, 0,
	)
	if hwnd != 0 && font != 0 {
		sendMessageW.Call(hwnd, wmSetFont, font, 1)
	}
	return hwnd
}

func getControlText(hwnd uintptr) string {
	length, _, _ := getWindowTextLengthW.Call(hwnd)
	if length == 0 {
		return ""
	}
	buf := make([]uint16, length+1)
	getWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), length+1)
	return syscall.UTF16ToString(buf)
}

func setControlText(hwnd uintptr, value string) {
	txt, _ := syscall.UTF16PtrFromString(value)
	setWindowText.Call(hwnd, uintptr(unsafe.Pointer(txt)))
}

func normalizeWizardDir(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	return strings.TrimRight(filepath.FromSlash(trimmed), `\`)
}

func browseForInstallFolder(owner uintptr, current string) string {
	hr, _, _ := coInitializeEx.Call(0, 2) // COINIT_APARTMENTTHREADED
	if hr == 0 || hr == 1 {
		defer coUninitialize.Call()
	}
	initial := normalizeWizardDir(current)
	if initial != "" {
		if _, err := os.Stat(initial); err != nil {
			parent := filepath.Dir(initial)
			if _, perr := os.Stat(parent); perr == nil {
				initial = parent
			}
		}
	}
	initialPtr, _ := syscall.UTF16PtrFromString(initial)
	cb := syscall.NewCallback(func(hwnd uintptr, uMsg uint32, _, _ uintptr) uintptr {
		if uMsg == bffmInitialized && initialPtr != nil && initial != "" {
			sendMessageW.Call(hwnd, bffmSetSelection, 1, uintptr(unsafe.Pointer(initialPtr)))
		}
		return 0
	})
	titlePtr, _ := syscall.UTF16PtrFromString(text("选择 RokBot 安装目录", "Choose RokBot installation folder"))
	displayBuf := make([]uint16, 32768)
	bi := browseInfoW{
		hwndOwner:      owner,
		pszDisplayName: &displayBuf[0],
		lpszTitle:      titlePtr,
		ulFlags:        bifReturnOnlyFs | bifEditBox | bifNewDialog,
		lpfn:           cb,
	}
	pidl, _, _ := shBrowseForFolderW.Call(uintptr(unsafe.Pointer(&bi)))
	runtime.KeepAlive(initialPtr)
	if pidl == 0 {
		return ""
	}
	defer coTaskMemFree.Call(pidl)
	pathBuf := make([]uint16, 32768)
	ok, _, _ := shGetPathFromIDListW.Call(pidl, uintptr(unsafe.Pointer(&pathBuf[0])))
	if ok == 0 {
		return ""
	}
	picked := strings.TrimRight(syscall.UTF16ToString(pathBuf), `\`)
	if picked == "" {
		return ""
	}
	if !strings.EqualFold(filepath.Base(picked), appName) {
		entries, err := os.ReadDir(picked)
		if err == nil && len(entries) > 0 && checkMarker(picked) != nil {
			if _, rErr := plainPath(filepath.Join(picked, receiptName)); errors.Is(rErr, os.ErrNotExist) {
				picked = filepath.Join(picked, appName)
			}
		}
	}
	return picked
}

// wizardPhases is the three-step flow the sidebar lists: folder, install,
// finished. It also drives the step indicator and the button captions.
const (
	phaseOptions = iota
	phaseInstalling
	phaseDone
)

type wizardState struct {
	self       string
	version    string
	shell      shellIntegration
	hwnd       uintptr
	dpi        int32
	fontBody   uintptr
	fontStrong uintptr
	fontSmall  uintptr
	fontButton uintptr
	scale      func(int32) int32
	banner     *canvas
	badge      *canvas

	mu          sync.Mutex
	phase       int
	installing  bool
	progressPct int
	statusText  string
	installErr  error
	cancelled   bool
	finalDir    string
	sideBySide  bool
	launched    bool
}

func (w *wizardState) postProgress(pct int, status string) {
	w.mu.Lock()
	w.progressPct = pct
	w.statusText = status
	w.mu.Unlock()
	if w.hwnd != 0 {
		postMessageW.Call(w.hwnd, wmSetProgress, 0, 0)
	}
}

// setPhase moves the wizard to another step and relabels the footer.
func (w *wizardState) setPhase(phase int) {
	w.mu.Lock()
	w.phase = phase
	w.mu.Unlock()
	if w.hwnd != 0 {
		postMessageW.Call(w.hwnd, wmSetPhase, 0, 0)
	}
}

func (w *wizardState) applyProgress() {
	w.mu.Lock()
	pct := w.progressPct
	status := w.statusText
	w.mu.Unlock()
	if lbl, _, _ := getDlgItem.Call(w.hwnd, idStatusLbl); lbl != 0 {
		if status != "" {
			setControlText(lbl, status)
		}
	}
	if bar, _, _ := getDlgItem.Call(w.hwnd, idProgressBar); bar != 0 {
		setControlText(bar, fmt.Sprint(pct))
		// InvalidateTextRect-style refresh: tell the owner-drawn bar to repaint.
		redrawWindow.Call(bar, 0, 0, 0, 0x0001|0x0100|0x0400)
	}
}

func (w *wizardState) applyPhase() {
	w.mu.Lock()
	phase := w.phase
	w.mu.Unlock()
	ok, _, _ := getDlgItem.Call(w.hwnd, idOk)
	if ok != 0 {
		switch phase {
		case phaseOptions:
			setControlText(ok, text("安装", "Install"))
			enableWindow.Call(ok, 1)
		case phaseInstalling:
			setControlText(ok, text("安装中…", "Installing…"))
			enableWindow.Call(ok, 0)
		case phaseDone:
			setControlText(ok, text("完成", "Finish"))
			enableWindow.Call(ok, 1)
		}
	}
	if cancel, _, _ := getDlgItem.Call(w.hwnd, idCancel); cancel != 0 {
		label := text("取消", "Cancel")
		if phase == phaseDone {
			label = text("关闭", "Close")
		}
		setControlText(cancel, label)
	}
	edit, _, _ := getDlgItem.Call(w.hwnd, idPathEdit)
	browse, _, _ := getDlgItem.Call(w.hwnd, idBrowseBtn)
	desk, _, _ := getDlgItem.Call(w.hwnd, idDesktopChk)
	launch, _, _ := getDlgItem.Call(w.hwnd, idLaunchChk)
	if phase != phaseOptions {
		if edit != 0 {
			enableWindow.Call(edit, 0)
		}
		if browse != 0 {
			enableWindow.Call(browse, 0)
		}
		if desk != 0 {
			enableWindow.Call(desk, 0)
		}
	}
	if launch != 0 {
		show := uintptr(0)
		if phase == phaseDone {
			show = 1
		}
		showWindow.Call(launch, show)
	}
	if label, _, _ := getDlgItem.Call(w.hwnd, idPhaseLbl); label != 0 {
		setControlText(label, phaseCaption(phase))
		redrawWindow.Call(label, 0, 0, 0, 0x0001|0x0100|0x0400)
	}
	// The banner's step indicator follows the phase.
	redrawWindow.Call(w.hwnd, 0, 0, 0, 0x0001|0x0100|0x0400)
}

func phaseCaption(phase int) string {
	switch phase {
	case phaseInstalling:
		return text("正在安装", "Installing")
	case phaseDone:
		return text("安装完成", "Ready to go")
	}
	return text("选择位置", "Choose a folder")
}

func (w *wizardState) startInstall() {
	edit, _, _ := getDlgItem.Call(w.hwnd, idPathEdit)
	rawDir := getControlText(edit)
	chosenDir := normalizeWizardDir(rawDir)
	if err := checkLocation(chosenDir); err != nil {
		tell(text("安装路径无效：\n", "Invalid installation directory:\n")+err.Error(), mbIconError)
		return
	}
	chk, _, _ := getDlgItem.Call(w.hwnd, idDesktopChk)
	desktop := true
	if chk != 0 {
		checked, _, _ := sendMessageW.Call(chk, bmGetCheck, 0, 0)
		desktop = checked == bstChecked
	}

	w.mu.Lock()
	w.installing = true
	w.installErr = nil
	w.cancelled = false
	w.finalDir = chosenDir
	w.sideBySide = false
	w.mu.Unlock()

	w.setPhase(phaseInstalling)
	w.setControlsEnabled(false)
	w.postProgress(0, text("正在准备安装…", "Preparing installation…"))

	go func() {
		finalDir, sideBySide, cancelled, err := runWizardInstall(w.self, chosenDir, w.version, w.shell, desktop, w.postProgress)
		w.mu.Lock()
		w.installing = false
		w.finalDir = finalDir
		w.sideBySide = sideBySide
		w.cancelled = cancelled
		w.installErr = err
		w.mu.Unlock()
		postMessageW.Call(w.hwnd, wmInstallDone, 0, 0)
	}()
}

// setControlsEnabled greys the folder row while files are written and re-enables
// it only when the wizard can still act (failure or cancellation).
func (w *wizardState) setControlsEnabled(enabled bool) {
	flag := uintptr(0)
	if enabled {
		flag = 1
	}
	for _, id := range []uintptr{idPathEdit, idBrowseBtn, idDesktopChk} {
		ctrl, _, _ := getDlgItem.Call(w.hwnd, id)
		if ctrl != 0 {
			enableWindow.Call(ctrl, flag)
		}
	}
	sysMenu, _, _ := getSystemMenu.Call(w.hwnd, 0)
	if sysMenu != 0 {
		state := uintptr(mfByCommand | mfGrayed)
		if enabled {
			state = uintptr(mfByCommand | mfEnabled)
		}
		enableMenuItem.Call(sysMenu, scClose, state)
	}
}

func (w *wizardState) handleInstallDone() {
	w.mu.Lock()
	err := w.installErr
	cancelled := w.cancelled
	finalDir := w.finalDir
	sideBySide := w.sideBySide
	w.mu.Unlock()

	if err != nil {
		w.setPhase(phaseOptions)
		w.setControlsEnabled(true)
		w.postProgress(0, text("安装未完成，可修改目录后重试", "Installation did not finish. Adjust the folder and retry."))
		if errors.Is(err, errInUse) {
			tell(text("RokBot 正在运行，请先退出。", errInUse.Error()), mbIconError)
		} else {
			tell(text("操作未完成：", "The operation did not finish: ")+err.Error(), mbIconError)
		}
		return
	}
	if cancelled {
		w.setPhase(phaseOptions)
		w.setControlsEnabled(true)
		w.postProgress(0, text("已取消，可修改目录后重新安装", "Cancelled. Adjust the folder or click Cancel."))
		return
	}
	// The finish page replaces the folder row: a branded confirmation with an
	// optional launch. Side-by-side installs explain which copy was written.
	summary := fmt.Sprintf(text("已安装到 %s", "Installed to %s"), finalDir)
	if sideBySide {
		summary = fmt.Sprintf(text("已并行安装到 %s（沿用原有配对与设置）", "Installed side by side at %s (reuses your pairing and settings)"), finalDir)
	}
	w.postProgress(100, summary)
	w.setPhase(phaseDone)
}

func (w *wizardState) finishAndClose() {
	chk, _, _ := getDlgItem.Call(w.hwnd, idLaunchChk)
	want := false
	if chk != 0 {
		checked, _, _ := sendMessageW.Call(chk, bmGetCheck, 0, 0)
		want = checked == bstChecked
	}
	w.mu.Lock()
	finalDir := w.finalDir
	w.mu.Unlock()
	destroyWindow.Call(w.hwnd)
	if want && finalDir != "" {
		command := exec.Command(filepath.Join(finalDir, exeName))
		command.Dir = finalDir
		command.Start()
	}
}

func runInstallWizard(self, initialDir, version string, shell shellIntegration, migrate bool) (err error) {
	if migrate {
		return installEntry(self, initialDir, version, shell, true)
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	dpi := initGUI()
	scale := func(px int32) int32 { return px * dpi / 96 }

	hInstance, _, _ := getModuleHandleW.Call(0)
	fontBody := createGUIFont(dpi, 9, 400)
	fontStrong := createGUIFont(dpi, 14, 600)
	fontSmall := createGUIFont(dpi, 8, 400)
	fontButton := createGUIFont(dpi, 9, 600)
	defer func() {
		for _, font := range []uintptr{fontBody, fontStrong, fontSmall, fontButton} {
			if font != 0 {
				deleteObject.Call(font)
			}
		}
	}()

	w := &wizardState{
		self:       self,
		version:    version,
		shell:      shell,
		dpi:        dpi,
		fontBody:   fontBody,
		fontStrong: fontStrong,
		fontSmall:  fontSmall,
		fontButton: fontButton,
		scale:      scale,
	}

	var wndProc uintptr
	wndProc = syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
		switch msg {
		case wmEraseBkgnd:
			// A painted window: blank the background with the content colour so
			// resizing never flashes the system grey.
			hdc := wParam
			brush, _, _ := createSolidBrush.Call(uintptr(brandPaper))
			if brush != 0 {
				hwndRect := rect{}
				getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&hwndRect)))
				fillRect.Call(hdc, uintptr(unsafe.Pointer(&hwndRect)), brush)
				deleteObject.Call(brush)
			}
			return 1
		case wmPaint:
			w.paint(hwnd)
			return 0
		case wmCtlColorBtn:
			// Buttons are owner-drawn; give the static caption row the paper colour.
			brush, _, _ := createSolidBrush.Call(uintptr(brandPaper))
			return brush
		case wmCtlColorStatic:
			setBkMode.Call(wParam, transparentMode)
			setTextColor.Call(wParam, uintptr(brandInk))
			brush, _, _ := createSolidBrush.Call(uintptr(brandPaper))
			return brush
		case wmCtlColorEdit:
			setBkMode.Call(wParam, transparentMode)
			setTextColor.Call(wParam, uintptr(brandInk))
			brush, _, _ := createSolidBrush.Call(uintptr(brandPaper))
			return brush
		case wmDrawItem:
			if lParam != 0 {
				// lParam points at a DRAWITEMSTRUCT owned by the control for the
				// duration of WM_DRAWITEM. go vet flags the uintptr->pointer
				// conversion, which is the documented Win32 contract here.
				dis := (*drawItemStruct)(unsafe.Pointer(lParam))
				if id := int(dis.CtlID); id == idOk || id == idCancel || id == idBrowseBtn {
					w.drawButton(dis)
					return 0
				}
				if dis.CtlID == idProgressBar {
					w.drawProgress(dis)
					return 0
				}
			}
			return 0
		case wmSetProgress:
			w.applyProgress()
			return 0
		case wmSetPhase:
			w.applyPhase()
			return 0
		case wmInstallDone:
			w.handleInstallDone()
			return 0
		case wmCommand:
			id := wParam & 0xffff
			code := (wParam >> 16) & 0xffff
			if code == bnClicked {
				switch id {
				case idBrowseBtn:
					edit, _, _ := getDlgItem.Call(hwnd, idPathEdit)
					if picked := browseForInstallFolder(hwnd, getControlText(edit)); picked != "" {
						setControlText(edit, picked)
					}
					return 0
				case idOk:
					w.mu.Lock()
					phase := w.phase
					w.mu.Unlock()
					if phase == phaseDone {
						w.finishAndClose()
						return 0
					}
					w.startInstall()
					return 0
				case idCancel:
					w.mu.Lock()
					busy := w.installing
					w.mu.Unlock()
					if !busy {
						destroyWindow.Call(hwnd)
					}
					return 0
				}
			}
		case wmClose:
			w.mu.Lock()
			busy := w.installing
			w.mu.Unlock()
			if !busy {
				destroyWindow.Call(hwnd)
			}
			return 0
		case wmDestroy:
			postQuitMessage.Call(0)
			return 0
		}
		res, _, _ := defWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
		return res
	})

	className, _ := syscall.UTF16PtrFromString("RokBotLocalSetupWizard")
	cursor, _, _ := loadCursorW.Call(0, idcArrow)
	icon, _, _ := loadIconW.Call(hInstance, 1)
	if icon == 0 {
		icon, _, _ = loadIconW.Call(0, idiApplication)
	}
	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   wndProc,
		hInstance:     syscall.Handle(hInstance),
		hIcon:         syscall.Handle(icon),
		hCursor:       syscall.Handle(cursor),
		hbrBackground: 0,
		lpszClassName: className,
		hIconSm:       syscall.Handle(icon),
	}
	registerClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	// Sidebar + content column, with a hairline between them.
	bannerW := scale(brandBannerWidth)
	winW, winH := scale(612), scale(brandBannerHeight)
	screenW, _, _ := systemMetrics.Call(0)
	screenH, _, _ := systemMetrics.Call(1)
	x := (int32(screenW) - winW) / 2
	y := (int32(screenH) - winH) / 2

	title := text("安装 RokBot", "Install RokBot")
	titlePtr, _ := syscall.UTF16PtrFromString(title)
	style := uintptr(wsOverlapped | wsCaption | wsSysMenu | wsMinimizeBox | wsVisible)
	hwnd, _, _ := createWindow.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(titlePtr)),
		style,
		uintptr(x), uintptr(y), uintptr(winW), uintptr(winH),
		0, 0, hInstance, 0,
	)
	if hwnd == 0 {
		return installEntry(self, initialDir, version, shell, false)
	}
	w.hwnd = hwnd

	// Render the sidebar and the heading badge once; the window blits them.
	dc, _, _ := getDC.Call(hwnd)
	w.banner = banner(dc, dpi)
	if dc != 0 {
		releaseDC.Call(hwnd, dc)
	}

	existingUpgrade := false
	if old, _, inspectErr := inspectDirectory(initialDir, true); inspectErr == nil && old != nil {
		existingUpgrade = true
	}

	left := bannerW + scale(1)
	pad := scale(26)
	contentW := winW - left - pad*2
	contentX := left + pad

	heading := text("欢迎安装 RokBot", "Welcome to RokBot")
	if existingUpgrade {
		heading = text("升级 RokBot", "Update RokBot")
	}
	badgeSize := scale(34)
	w.badge = brandIcon(dc, badgeSize)
	createControl(0, "STATIC", heading,
		wsChild|wsVisible|ssLeft|ssNoPrefix, contentX+badgeSize+scale(12), scale(26), contentW-badgeSize-scale(12), scale(26), hwnd, 0, hInstance, fontStrong)
	sub := fmt.Sprintf(text("版本 %s · 连接你自己的 Host", "Version %s · connects to your own Host"), version)
	if existingUpgrade {
		sub = text("检测到已有安装，将覆盖升级并保留配对与设置", "Existing installation found — upgrades in place and keeps your pairing")
	}
	createControl(0, "STATIC", sub,
		wsChild|wsVisible|ssLeft|ssNoPrefix, contentX+badgeSize+scale(12), scale(50), contentW-badgeSize-scale(12), scale(18), hwnd, 0, hInstance, fontSmall)

	createControl(0, "STATIC", text("安装位置", "Install location"),
		wsChild|wsVisible|ssLeft|ssNoPrefix, contentX, scale(92), contentW, scale(18), hwnd, 0, hInstance, fontSmall)

	// The folder field gets most of the row; the browse button stays compact so a
	// long %LOCALAPPDATA% path still shows its tail instead of clipping.
	browseW := scale(72)
	editW := contentW - browseW - scale(8)
	edit := createControl(wsExClientEdge, "EDIT", initialDir,
		wsChild|wsVisible|wsTabStop|esAutoHScroll, contentX, scale(114), editW, scale(28), hwnd, idPathEdit, hInstance, fontBody)
	if edit != 0 {
		sendMessageW.Call(edit, emSetLimitText, 32760, 0)
	}
	createControl(0, "BUTTON", text("浏览…", "Browse…"),
		wsChild|wsVisible|wsTabStop|bsOwnerDraw, contentX+editW+scale(8), scale(113), browseW, scale(30), hwnd, idBrowseBtn, hInstance, fontSmall)

	chk := createControl(0, "BUTTON", text("创建桌面快捷方式", "Create a desktop shortcut"),
		wsChild|wsVisible|wsTabStop|bsAutoCheckBox, contentX, scale(152), contentW, scale(22), hwnd, idDesktopChk, hInstance, fontBody)
	if chk != 0 && !existingUpgrade {
		sendMessageW.Call(chk, bmSetCheck, bstChecked, 0)
	}
	launch := createControl(0, "BUTTON", text("立即启动 RokBot", "Launch RokBot now"),
		wsChild|wsTabStop|bsAutoCheckBox, contentX, scale(152), contentW, scale(22), hwnd, idLaunchChk, hInstance, fontBody)
	if launch != 0 {
		sendMessageW.Call(launch, bmSetCheck, bstChecked, 0)
	}

	// Status line + owner-drawn progress bar.
	w.statusText = text("点击“安装”开始，安装过程可随时取消。", "Click Install to start. You can cancel while it runs.")
	statusLbl := createControl(0, "STATIC", w.statusText,
		wsChild|wsVisible|ssLeft|ssNoPrefix, contentX, scale(186), contentW, scale(20), hwnd, idStatusLbl, hInstance, fontSmall)
	createControl(0, "STATIC", "", wsChild|wsVisible|bsOwnerDraw,
		contentX, scale(210), contentW, scale(6), hwnd, idProgressBar, hInstance, 0)
	_ = statusLbl

	// Footer: right-aligned primary + secondary buttons on a hairline.
	btnW, btnH := scale(92), scale(32)
	btnY := winH - scale(52)
	createControl(0, "BUTTON", text("取消", "Cancel"),
		wsChild|wsVisible|wsTabStop|bsOwnerDraw, winW-pad-btnW, btnY, btnW, btnH, hwnd, idCancel, hInstance, fontButton)
	createControl(0, "BUTTON", text("安装", "Install"),
		wsChild|wsVisible|wsTabStop|bsOwnerDraw|bsDefPushButton, winW-pad-btnW*2-scale(10), btnY, btnW, btnH, hwnd, idOk, hInstance, fontButton)

	w.applyPhase()

	var m winMsg
	for {
		ret, _, _ := getMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
		if int32(ret) <= 0 {
			break
		}
		handled, _, _ := isDialogMessageW.Call(hwnd, uintptr(unsafe.Pointer(&m)))
		if handled == 0 {
			translateMessage.Call(uintptr(unsafe.Pointer(&m)))
			dispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
		}
	}
	runtime.KeepAlive(wndProc)
	w.banner.release()
	if w.badge != nil {
		w.badge.release()
	}
	return nil
}

func runWizardInstall(self, dir, version string, shell shellIntegration, desktop bool, onProgress func(int, string)) (finalDir string, sideBySide bool, cancelled bool, err error) {
	opt := installOptions{desktopShortcut: &desktop}
	done, err := installToGuided(self, dir, version, shell, opt, false, onProgress)
	if err == nil {
		return dir, false, !done, nil
	}
	var legacy legacyInstallation
	if !errors.As(err, &legacy) {
		return dir, false, false, err
	}
	if !ask(fmt.Sprintf(text("保留旧安装 %s，在旁边安装新版本到 %s？\n两者共用已有的配对和设置，请先退出旧客户端。",
		"Keep the old installation at %s and install the new version alongside it at %s?\nBoth use the existing pairing and settings. Quit the old client first."), dir, siblingDirectory(dir)), mbIconInfo|mbDefButton2) {
		return dir, false, true, nil
	}
	if !legacyDirectory(dir) {
		return dir, false, false, fmt.Errorf("not a marker-only legacy installation: %s; /D= must name the old installation", dir)
	}
	target := siblingDirectory(dir)
	opt.legacy = dir
	done, err = installToGuided(self, target, version, shell, opt, false, onProgress)
	return target, true, !done, err
}

// asyncProgress keeps a dedicated UI thread responsive during non-wizard installs.
type asyncProgress struct {
	hwnd   uintptr
	mu     sync.Mutex
	text   string
	closed chan struct{}
}

func showAsyncProgress(message string) *asyncProgress {
	if silent {
		return &asyncProgress{}
	}
	ap := &asyncProgress{text: message, closed: make(chan struct{})}
	ready := make(chan uintptr, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		defer close(ap.closed)

		dpi := initGUI()
		scale := func(px int32) int32 { return px * dpi / 96 }
		font := createGUIFont(dpi, 9, 400)
		defer func() {
			if font != 0 {
				deleteObject.Call(font)
			}
		}()

		var wndProc uintptr
		wndProc = syscall.NewCallback(func(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
			switch msg {
			case wmPaint:
				// Paint the paper background and blit the brand mark in the corner.
				var ps paintStruct
				hdc, _, _ := beginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
				if hdc != 0 {
					var client rect
					getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&client)))
					paper, _, _ := createSolidBrush.Call(uintptr(brandPaper))
					if paper != 0 {
						fillRect.Call(hdc, uintptr(unsafe.Pointer(&client)), paper)
						deleteObject.Call(paper)
					}
					if mark := brandIcon(hdc, scale(28)); mark != nil {
						bitBlt.Call(hdc, uintptr(scale(12)), uintptr(scale(12)), uintptr(mark.w), uintptr(mark.h), mark.dc, 0, 0, srcCopy)
						mark.release()
					}
					line, _, _ := createSolidBrush.Call(uintptr(brandSky))
					if line != 0 {
						stripe := rect{0, 0, scale(4), client.bottom}
						fillRect.Call(hdc, uintptr(unsafe.Pointer(&stripe)), line)
						deleteObject.Call(line)
					}
					endPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
				}
				return 0
			case wmCtlColorStatic:
				setBkMode.Call(wParam, transparentMode)
				setTextColor.Call(wParam, uintptr(brandInk))
				brush, _, _ := createSolidBrush.Call(uintptr(brandPaper))
				return brush
			case wmProgressText:
				ap.mu.Lock()
				t := ap.text
				ap.mu.Unlock()
				if lbl, _, _ := getDlgItem.Call(hwnd, idStatusLbl); lbl != 0 {
					setControlText(lbl, t)
				}
				return 0
			case wmCloseProgress:
				destroyWindow.Call(hwnd)
				return 0
			case wmClose:
				return 0
			case wmDestroy:
				postQuitMessage.Call(0)
				return 0
			}
			res, _, _ := defWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
			return res
		})

		hInstance, _, _ := getModuleHandleW.Call(0)
		className, _ := syscall.UTF16PtrFromString("RokBotLocalProgressWindow")
		icon, _, _ := loadIconW.Call(hInstance, 1)
		wc := wndClassExW{
			cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
			lpfnWndProc:   wndProc,
			hInstance:     syscall.Handle(hInstance),
			hIcon:         syscall.Handle(icon),
			hbrBackground: 0,
			lpszClassName: className,
		}
		registerClassExW.Call(uintptr(unsafe.Pointer(&wc)))

		width, height := scale(420), scale(96)
		screenW, _, _ := systemMetrics.Call(0)
		screenH, _, _ := systemMetrics.Call(1)
		titlePtr, _ := syscall.UTF16PtrFromString(appName)
		hwnd, _, _ := createWindow.Call(
			0x8, // WS_EX_TOPMOST
			uintptr(unsafe.Pointer(className)),
			uintptr(unsafe.Pointer(titlePtr)),
			uintptr(wsOverlapped|wsCaption|wsVisible),
			uintptr((int32(screenW)-width)/2), uintptr((int32(screenH)-height)/2),
			uintptr(width), uintptr(height),
			0, 0, hInstance, 0,
		)
		if hwnd != 0 {
			createControl(0, "STATIC", message,
				wsChild|wsVisible|0x1|0x200|ssNoPrefix,
				scale(12), scale(14), width-scale(32), scale(36), hwnd, idStatusLbl, hInstance, font)
		}
		ready <- hwnd
		if hwnd == 0 {
			return
		}
		var m winMsg
		for {
			ret, _, _ := getMessageW.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0)
			if int32(ret) <= 0 {
				break
			}
			translateMessage.Call(uintptr(unsafe.Pointer(&m)))
			dispatchMessageW.Call(uintptr(unsafe.Pointer(&m)))
		}
		runtime.KeepAlive(wndProc)
	}()
	ap.hwnd = <-ready
	return ap
}

func (p *asyncProgress) set(message string) {
	if p == nil || p.hwnd == 0 {
		return
	}
	p.mu.Lock()
	p.text = message
	p.mu.Unlock()
	postMessageW.Call(p.hwnd, wmProgressText, 0, 0)
}

func (p *asyncProgress) close() {
	if p == nil || p.hwnd == 0 {
		return
	}
	postMessageW.Call(p.hwnd, wmCloseProgress, 0, 0)
	<-p.closed
	p.hwnd = 0
}
