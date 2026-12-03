//go:build windows

package main

import (
	"math"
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

// drawItemStruct mirrors DRAWITEMSTRUCT from winuser.h. Buttons, checkboxes and
// the progress bar are owner-drawn so every control matches the product surface.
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
	odsDisabled = 0x0004
	odsFocus    = 0x0010
	odsDefault  = 0x0020
)

func (w *wizardState) footerTop(clientBottom int32) int32 {
	return clientBottom - w.scale(70)
}

func (w *wizardState) footerColor() uint32 {
	return mixColor(brandPaper, brandWash, 0.55)
}

func (w *wizardState) inputRect(clientRight int32) rect {
	bannerW := w.scale(brandBannerWidth)
	pad := w.scale(28)
	contentX := bannerW + w.scale(1) + pad
	contentW := clientRight - contentX - pad
	browseW := w.scale(80)
	editBoxW := contentW - browseW - w.scale(10)
	return rect{contentX, w.scale(128), contentX + editBoxW, w.scale(166)}
}

func (w *wizardState) cardRect(clientRight int32) rect {
	bannerW := w.scale(brandBannerWidth)
	pad := w.scale(28)
	contentX := bannerW + w.scale(1) + pad
	contentW := clientRight - contentX - pad
	return rect{contentX, w.scale(104), contentX + contentW, w.scale(204)}
}

// paint double-buffers the entire client area (paper, sidebar, stepper,
// hairlines, header badge, input/finish card, and footer) for zero flicker.
func (w *wizardState) paint(hwnd uintptr) {
	var ps paintStruct
	screenDC, _, _ := beginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	if screenDC == 0 {
		return
	}
	defer endPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))

	var client rect
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&client)))
	if client.right <= 0 || client.bottom <= 0 {
		return
	}

	buf := newCanvas(screenDC, client.right, client.bottom)
	if buf == nil {
		return
	}
	defer buf.release()
	dc := buf.dc

	surf := buf.surface()
	buf.fill(brandPaper)

	bannerW := w.scale(brandBannerWidth)
	if w.banner != nil {
		blitH := client.bottom
		if w.banner.h < blitH {
			blitH = w.banner.h
		}
		bitBlt.Call(dc, 0, 0, uintptr(bannerW), uintptr(blitH), w.banner.dc, 0, 0, srcCopy)
		w.paintSteps(buf, bannerW)
	}

	hairline := w.scale(1)
	if hairline < 1 {
		hairline = 1
	}
	surf.fillRectColor(bannerW-hairline, 0, bannerW, client.bottom, brandLine)

	contentX := bannerW + hairline + w.scale(28)
	contentRight := client.right - w.scale(28)
	surf.fillRectColor(contentX, w.scale(84), contentRight, w.scale(84)+hairline, brandLine)

	footerY := w.footerTop(client.bottom)
	surf.fillRectColor(bannerW, footerY, client.right, footerY+hairline, brandLine)
	surf.fillRectColor(bannerW, footerY+hairline, client.right, client.bottom, w.footerColor())

	if w.badge != nil {
		bitBlt.Call(dc, uintptr(contentX), uintptr(w.scale(26)), uintptr(w.badge.w), uintptr(w.badge.h), w.badge.dc, 0, 0, srcCopy)
	}

	w.mu.Lock()
	phase := w.phase
	editFocused := w.editFocused
	doneSummary := w.doneSummary
	w.mu.Unlock()

	if phase != phaseDone {
		inR := w.inputRect(client.right)
		fill := brandPaper
		border := mixColor(brandLine, brandOutline, 0.35)
		strokeW := 1.0
		if phase == phaseInstalling {
			fill = brandWash
			border = brandLine
		} else if editFocused {
			border = brandSky
			strokeW = 1.5
		}
		surf.fillRoundedBox(inR.left, inR.top, inR.right, inR.bottom, float64(w.scale(8)), fill, border, strokeW)
	} else {
		card := w.cardRect(client.right)
		border := mixColor(brandSky, brandLine, 0.45)
		surf.fillRoundedBox(card.left, card.top, card.right, card.bottom, float64(w.scale(10)), brandWash, border, 1.0)

		badgeR := float64(w.scale(15))
		badgeCX := float64(card.left + w.scale(30))
		badgeCY := float64(card.top + w.scale(32))
		surf.fillDisc(badgeCX, badgeCY, badgeR, brandSky, 1)
		surf.drawCheckmark(badgeCX, badgeCY, float64(w.scale(16)), math.Max(1.8, float64(w.scale(2))), brandPaper)

		textX := card.left + w.scale(56)
		textR := card.right - w.scale(18)
		buf.text(text("安装已就绪", "Installation complete"), rect{textX, card.top + w.scale(16), textR, card.top + w.scale(40)}, w.dpi, 10.5, 600, brandInk, dtLeft|dtSingleLine)
		if doneSummary != "" {
			buf.text(doneSummary, rect{textX, card.top + w.scale(42), textR, card.bottom - w.scale(12)}, w.dpi, 8.5, 400, brandInkSoft, dtLeft|dtWordBreak)
		}
	}

	bitBlt.Call(screenDC, 0, 0, uintptr(client.right), uintptr(client.bottom), dc, 0, 0, srcCopy)
}

// paintSteps draws the 3-step vertical timeline on the sidebar canvas.
func (w *wizardState) paintSteps(buf *canvas, bannerW int32) {
	steps := []struct{ zh, en string }{
		{"选择位置", "Choose folder"},
		{"安装文件", "Install files"},
		{"完成", "Finish"},
	}
	w.mu.Lock()
	phase := w.phase
	w.mu.Unlock()

	surf := buf.surface()
	baseY := w.scale(206)
	stepH := w.scale(38)
	cx := float64(w.scale(34))
	lineW := w.scale(2)
	if lineW < 2 {
		lineW = 2
	}

	for i := 0; i < len(steps)-1; i++ {
		y0 := baseY + int32(i)*stepH + w.scale(10)
		y1 := baseY + int32(i+1)*stepH + w.scale(10)
		segColor := mixColor(brandMistLow, brandOutline, 0.32)
		if i < phase {
			segColor = brandSky
		}
		lx := int32(math.Round(cx)) - lineW/2
		surf.fillRectColor(lx, y0, lx+lineW, y1, segColor)
	}

	for i, step := range steps {
		y := baseY + int32(i)*stepH
		cy := float64(y + w.scale(10))
		label := text(step.zh, step.en)
		color := brandInkSoft
		weight := int32(400)
		if i == phase {
			color = brandInk
			weight = 600
			surf.fillDisc(cx, cy, float64(w.scale(11)), brandSky, 0.22)
			surf.fillDisc(cx, cy, float64(w.scale(7)), brandSky, 1)
			surf.fillDisc(cx, cy, math.Max(2, float64(w.scale(2))), brandPaper, 1)
		} else if i < phase {
			color = mixColor(brandInk, brandInkSoft, 0.35)
			surf.fillDisc(cx, cy, float64(w.scale(8)), brandSky, 1)
			surf.drawCheckmark(cx, cy, float64(w.scale(10)), math.Max(1.5, float64(w.scale(2))), brandPaper)
		} else {
			surf.fillDisc(cx, cy, float64(w.scale(7)), brandPaper, 0.75)
			surf.strokeRing(cx, cy, float64(w.scale(7)), math.Max(1.2, 1.5*float64(w.dpi)/96.0), brandOutline)
		}
		r := rect{w.scale(52), y, bannerW - w.scale(14), y + w.scale(20)}
		buf.text(label, r, w.dpi, 9, weight, color, dtLeft|dtVCenter|dtSingleLine)
	}
}

// drawButton paints anti-aliased owner-drawn buttons with hover, pressed,
// disabled and focus states onto an offscreen DIB before blitting.
func (w *wizardState) drawButton(dis *drawItemStruct) {
	r := dis.rcItem
	bw, bh := r.right-r.left, r.bottom-r.top
	if bw <= 0 || bh <= 0 {
		return
	}
	c := newCanvas(dis.hDC, bw, bh)
	if c == nil {
		return
	}
	defer c.release()

	w.mu.Lock()
	hovered := w.hoverID == dis.CtlID
	w.mu.Unlock()

	disabled := dis.itemState&odsDisabled != 0
	pressed := dis.itemState&odsSelected != 0
	focused := dis.itemState&odsFocus != 0
	primary := dis.CtlID == idOk

	bg := brandPaper
	if dis.CtlID == idOk || dis.CtlID == idCancel {
		bg = w.footerColor()
	}
	c.fill(bg)

	fill := brandPaper
	textColor := brandInk
	border := mixColor(brandLine, brandOutline, 0.4)
	if primary {
		fill = brandInk
		textColor = brandPaper
		border = brandInk
		if pressed && !disabled {
			fill = mixColor(brandInk, 0x000000, 0.25)
			border = fill
		} else if hovered && !disabled {
			fill = mixColor(brandInk, brandPaper, 0.14)
			border = fill
		}
	} else {
		if pressed && !disabled {
			fill = mixColor(brandWash, brandLine, 0.5)
			border = mixColor(brandSky, brandOutline, 0.45)
		} else if hovered && !disabled {
			fill = brandWash
			border = mixColor(brandSky, brandLine, 0.4)
		}
	}
	if disabled {
		if primary {
			fill = brandDisabled
			border = brandDisabled
		} else {
			fill = brandWash
			border = brandLine
			textColor = brandDisabled
		}
	}

	radius := float64(w.scale(8))
	surf := c.surface()
	surf.fillRoundedBox(0, 0, bw, bh, radius, fill, border, 1.0)
	if focused && !disabled {
		inset := w.scale(2)
		surf.fillRoundedBox(inset, inset, bw-inset, bh-inset, math.Max(2, radius-float64(inset)), fill, brandSky, 1.2)
	}

	label := getControlText(dis.hwndItem)
	pt := 9.0
	weight := int32(600)
	if dis.CtlID == idBrowseBtn {
		weight = 500
	}
	c.text(label, rect{0, 0, bw, bh}, w.dpi, pt, weight, textColor, dtCenter|dtVCenter|dtSingleLine)
	bitBlt.Call(dis.hDC, uintptr(r.left), uintptr(r.top), uintptr(bw), uintptr(bh), c.dc, 0, 0, srcCopy)
}

// drawCheckbox paints an owner-drawn rounded checkbox with anti-aliased check
// mark, hover/focus border and ClearType label text.
func (w *wizardState) drawCheckbox(dis *drawItemStruct) {
	r := dis.rcItem
	cw, ch := r.right-r.left, r.bottom-r.top
	if cw <= 0 || ch <= 0 {
		return
	}
	c := newCanvas(dis.hDC, cw, ch)
	if c == nil {
		return
	}
	defer c.release()

	c.fill(brandPaper)
	w.mu.Lock()
	hovered := w.hoverID == dis.CtlID
	checked := false
	if dis.CtlID == idDesktopChk {
		checked = w.desktopChecked
	} else if dis.CtlID == idLaunchChk {
		checked = w.launchChecked
	}
	w.mu.Unlock()

	disabled := dis.itemState&odsDisabled != 0
	focused := dis.itemState&odsFocus != 0

	box := w.scale(17)
	by := (ch - box) / 2
	radius := float64(w.scale(5))
	surf := c.surface()

	if checked {
		fill := brandInk
		if hovered && !disabled {
			fill = mixColor(brandInk, brandSky, 0.25)
		}
		if disabled {
			fill = brandDisabled
		}
		border := fill
		if focused && !disabled {
			border = brandSky
		}
		surf.fillRoundedBox(0, by, box, by+box, radius, fill, border, 1.2)
		surf.drawCheckmark(float64(box)/2, float64(by)+float64(box)/2, float64(box)*0.64, math.Max(1.6, float64(w.scale(2))), brandPaper)
	} else {
		fill := brandPaper
		border := brandOutline
		if hovered || focused {
			border = brandSky
		}
		if disabled {
			fill = brandWash
			border = brandLine
		}
		surf.fillRoundedBox(0, by, box, by+box, radius, fill, border, 1.4)
	}

	textColor := brandInk
	if disabled {
		textColor = brandDisabled
	}
	label := getControlText(dis.hwndItem)
	c.text(label, rect{box + w.scale(10), 0, cw, ch}, w.dpi, 9.0, 400, textColor, dtLeft|dtVCenter|dtSingleLine)
	bitBlt.Call(dis.hDC, uintptr(r.left), uintptr(r.top), uintptr(cw), uintptr(ch), c.dc, 0, 0, srcCopy)
}

func fillPill(surf *pixelSurface, x0, y0, x1, y1 int32, fill uint32) {
	rad := float64(y1-y0) / 2
	surf.fillRoundedBox(x0, y0, x1, y1, rad, fill, fill, 0)
}

// drawProgress paints the anti-aliased pill progress bar: a wash track with
// hairline border and a sky fill.
func (w *wizardState) drawProgress(dis *drawItemStruct) {
	r := dis.rcItem
	pw, ph := r.right-r.left, r.bottom-r.top
	if pw <= 0 || ph <= 0 {
		return
	}
	c := newCanvas(dis.hDC, pw, ph)
	if c == nil {
		return
	}
	defer c.release()

	c.fill(brandPaper)
	w.mu.Lock()
	pct := w.progressPct
	w.mu.Unlock()

	surf := c.surface()
	rad := float64(ph) / 2
	surf.fillRoundedBox(0, 0, pw, ph, rad, brandWash, brandLine, 1.0)
	if pct > 0 {
		if pct > 100 {
			pct = 100
		}
		fillW := int32(math.Round(float64(pw) * float64(pct) / 100.0))
		if fillW < ph {
			fillW = ph
		}
		if fillW > pw {
			fillW = pw
		}
		fillPill(surf, 0, 0, fillW, ph, brandSky)
	}
	bitBlt.Call(dis.hDC, uintptr(r.left), uintptr(r.top), uintptr(pw), uintptr(ph), c.dc, 0, 0, srcCopy)
}
