//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

var (
	beginPaint    = user32.NewProc("BeginPaint")
	endPaint      = user32.NewProc("EndPaint")
	getClientRect = user32.NewProc("GetClientRect")
)

const (
	wmEraseBkgnd  = 0x0014
	wmPaint       = 0x000F
	swHide        = 0
	swShow        = 5
	rdwInvalidate = 0x0001
	rdwErase      = 0x0004
	rdwUpdNow     = 0x0100
	rdwAll        = 0x0080
)

type paintStruct struct {
	hdc         uintptr
	fErase      int32
	rcPaint     rect
	fRestore    int32
	fIncUpdate  int32
	rgbReserved [32]byte
}

// drawItemStruct mirrors DRAWITEMSTRUCT from winuser.h. Button and progress
// controls are owner-drawn so the wizard does not inherit the grey Win32 look.
type drawItemStruct struct {
	CtlType    uint32
	CtlID      uint32
	itemID     uint32
	itemAction uint32
	itemState  uint32
	hwndItem   uintptr
	hDC        uintptr
	rcItem     rect
	itemData   uintptr
}

const (
	odsSelected = 0x0001
	odsFocus    = 0x0010
	odsDisabled = 0x0004
	odsDefault  = 0x0020
)

// paint redraws the whole client area: white paper, the sidebar, a hairline,
// the heading badge and the footer rule.
func (w *wizardState) paint(hwnd uintptr) {
	dc, _, _ := beginPaint.Call(hwnd, uintptr(unsafe.Pointer(&paintStruct{})))
	if dc == 0 {
		return
	}
	defer endPaint.Call(hwnd, 0)

	var client rect
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&client)))
	paper, _, _ := createSolidBrush.Call(uintptr(brandPaper))
	if paper != 0 {
		fillRect.Call(dc, uintptr(unsafe.Pointer(&client)), paper)
		deleteObject.Call(paper)
	}

	bannerW := w.scale(brandBannerWidth)
	if w.banner != nil {
		bitBlt.Call(dc, 0, 0, uintptr(bannerW), uintptr(client.bottom), w.banner.dc, 0, 0, srcCopy)
		// Step indicator along the bottom third of the sidebar.
		w.paintSteps(uintptr(dc), uintptr(bannerW))
	}
	hairline := w.scale(1)
	line, _, _ := createSolidBrush.Call(uintptr(brandLine))
	if line != 0 {
		edge := rect{bannerW - hairline, 0, bannerW, client.bottom}
		fillRect.Call(dc, uintptr(unsafe.Pointer(&edge)), line)
		footer := rect{bannerW, client.bottom - w.scale(64), client.right, client.bottom - w.scale(63)}
		fillRect.Call(dc, uintptr(unsafe.Pointer(&footer)), line)
		deleteObject.Call(line)
	}
	if w.badge != nil {
		contentX := bannerW + w.scale(26)
		bitBlt.Call(dc, uintptr(contentX), uintptr(w.scale(28)), uintptr(w.badge.w), uintptr(w.badge.h), w.badge.dc, 0, 0, srcCopy)
	}
}

// paintSteps lists the three phases with a marker on the active one.
func (w *wizardState) paintSteps(dc, bannerW uintptr) {
	steps := []struct{ zh, en string }{
		{"选择位置", "Choose folder"},
		{"安装文件", "Install files"},
		{"完成", "Finish"},
	}
	w.mu.Lock()
	phase := w.phase
	w.mu.Unlock()
	baseY := w.scale(238)
	stepH := w.scale(26)
	for i, step := range steps {
		y := baseY + int32(i)*stepH
		cx := w.scale(24)
		label := text(step.zh, step.en)
		color := brandInkSoft
		if i == phase {
			color = brandInk
			w.badgeDot(dc, cx, y+w.scale(7), w.scale(5), brandSky)
		} else if i < phase {
			w.badgeDot(dc, cx, y+w.scale(7), w.scale(4), brandInkSoft)
		} else {
			w.ring(dc, cx, y+w.scale(7), w.scale(4), brandInkSoft)
		}
		weight := int32(400)
		if i == phase {
			weight = 600
		}
		ptr, _ := syscall.UTF16FromString(label)
		r := rect{cx + w.scale(14), y, int32(bannerW) - w.scale(14), y + w.scale(18)}
		font := createFont(dc, w.dpi, 8.5, weight)
		if font != 0 {
			old, _, _ := selectObject.Call(dc, font)
			setBkMode.Call(dc, transparentMode)
			setTextColor.Call(dc, uintptr(color))
			drawTextW.Call(dc, uintptr(unsafe.Pointer(&ptr[0])), uintptr(len(ptr)-1), uintptr(unsafe.Pointer(&r)), uintptr(dtLeft|dtSingleLine|dtNoPrefix))
			selectObject.Call(dc, old)
			deleteObject.Call(font)
		}
	}
}

func (w *wizardState) badgeDot(dc uintptr, cx, cy, r int32, color uint32) {
	brush, _, _ := createSolidBrush.Call(uintptr(color))
	if brush == 0 {
		return
	}
	pen, _, _ := createPen.Call(psNull, 1, uintptr(color))
	oldBrush, _, _ := selectObject.Call(dc, brush)
	oldPen, _, _ := selectObject.Call(dc, pen)
	ellipse.Call(dc, uintptr(cx-r), uintptr(cy-r), uintptr(cx+r), uintptr(cy+r))
	selectObject.Call(dc, oldBrush)
	selectObject.Call(dc, oldPen)
	deleteObject.Call(brush)
	deleteObject.Call(pen)
}

func (w *wizardState) ring(dc uintptr, cx, cy, r int32, color uint32) {
	pen, _, _ := createPen.Call(psSolid, 1, uintptr(color))
	if pen == 0 {
		return
	}
	hollow, _, _ := getStockObject.Call(uintptr(nullBrush))
	oldBrush, _, _ := selectObject.Call(dc, hollow)
	oldPen, _, _ := selectObject.Call(dc, pen)
	ellipse.Call(dc, uintptr(cx-r), uintptr(cy-r), uintptr(cx+r), uintptr(cy+r))
	selectObject.Call(dc, oldBrush)
	selectObject.Call(dc, oldPen)
	deleteObject.Call(pen)
}

// drawButton paints the owner-drawn push buttons: the primary action is a solid
// ink capsule, secondary actions are outlined on white, both with a focus ring.
func (w *wizardState) drawButton(dis *drawItemStruct) {
	r := dis.rcItem
	disabled := dis.itemState&odsDisabled != 0
	primary := dis.CtlID == idOk
	hdc := dis.hDC

	fill := brandPaper
	textColor := brandInk
	border := brandLine
	if primary {
		fill = brandInk
		textColor = brandPaper
		border = brandInk
	}
	if disabled {
		if primary {
			fill = brandDisabled
			border = brandDisabled
		} else {
			textColor = brandDisabled
		}
	}
	radius := w.scale(8)
	roundedFill(hdc, r, radius, fill)
	roundedStroke(hdc, r, radius, border)
	if dis.itemState&odsFocus != 0 && !disabled {
		focus := r
		focus.left += w.scale(3)
		focus.top += w.scale(3)
		focus.right -= w.scale(3)
		focus.bottom -= w.scale(3)
		roundedStroke(hdc, focus, radius-w.scale(2), brandSky)
	}

	label := getControlText(dis.hwndItem)
	ptr, _ := syscall.UTF16FromString(label)
	setBkMode.Call(hdc, transparentMode)
	setTextColor.Call(hdc, uintptr(textColor))
	font := w.fontButton
	if font == 0 {
		font = createFont(hdc, w.dpi, 9, 600)
		defer deleteObject.Call(font)
	}
	old, _, _ := selectObject.Call(hdc, font)
	drawTextW.Call(hdc, uintptr(unsafe.Pointer(&ptr[0])), uintptr(len(ptr)-1), uintptr(unsafe.Pointer(&r)), uintptr(dtCenter|dtVCenter|dtSingleLine|dtNoPrefix))
	selectObject.Call(hdc, old)
}

// drawProgress paints the 6 px bar: a wash track and a sky fill, with the
// percentage following the status line instead of a percentage-on-bar label.
func (w *wizardState) drawProgress(dis *drawItemStruct) {
	r := dis.rcItem
	w.mu.Lock()
	pct := w.progressPct
	w.mu.Unlock()
	roundedFill(dis.hDC, r, (r.bottom-r.top)/2, brandWash)
	if pct <= 0 {
		return
	}
	if pct > 100 {
		pct = 100
	}
	fillRect := r
	fillRect.right = r.left + int32(float64(r.right-r.left)*float64(pct)/100)
	roundedFill(dis.hDC, fillRect, (r.bottom-r.top)/2, brandSky)
}

func roundedFill(dc uintptr, r rect, radius int32, color uint32) {
	brush, _, _ := createSolidBrush.Call(uintptr(color))
	if brush == 0 {
		return
	}
	pen, _, _ := createPen.Call(psNull, 1, uintptr(color))
	oldBrush, _, _ := selectObject.Call(dc, brush)
	oldPen, _, _ := selectObject.Call(dc, pen)
	width, height := r.right-r.left, r.bottom-r.top
	if width/2 < radius {
		radius = width / 2
	}
	if height/2 < radius {
		radius = height / 2
	}
	// RoundRect takes a corner ellipse diameter.
	roundRect.Call(dc, uintptr(r.left), uintptr(r.top), uintptr(r.right), uintptr(r.bottom), uintptr(radius*2), uintptr(radius*2))
	selectObject.Call(dc, oldBrush)
	selectObject.Call(dc, oldPen)
	deleteObject.Call(brush)
	deleteObject.Call(pen)
}

func roundedStroke(dc uintptr, r rect, radius int32, color uint32) {
	pen, _, _ := createPen.Call(psSolid, 1, uintptr(color))
	if pen == 0 {
		return
	}
	hollow, _, _ := getStockObject.Call(uintptr(nullBrush))
	oldBrush, _, _ := selectObject.Call(dc, hollow)
	oldPen, _, _ := selectObject.Call(dc, pen)
	roundRect.Call(dc, uintptr(r.left), uintptr(r.top), uintptr(r.right), uintptr(r.bottom), uintptr(radius*2), uintptr(radius*2))
	selectObject.Call(dc, oldBrush)
	selectObject.Call(dc, oldPen)
	deleteObject.Call(pen)
}
