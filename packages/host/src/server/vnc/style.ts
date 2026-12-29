export const VNC_EMBED_STYLE: string = `<style id="rokbot-vnc-embed-style">
html, body, #noVNC_container, #noVNC_screen {
  margin: 0 !important;
  padding: 0 !important;
  width: 100% !important;
  height: 100% !important;
  overflow: hidden !important;
  background: #000000 !important;
  border-radius: 0 !important;
  touch-action: none !important;
  overscroll-behavior: none !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
#noVNC_container > div,
#noVNC_screen > div {
  margin: 0 !important;
  padding: 0 !important;
  width: 100% !important;
  height: 100% !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  overflow: hidden !important;
  background: #000000 !important;
  touch-action: none !important;
}
#noVNC_container canvas,
#noVNC_screen canvas {
  flex: 0 0 auto !important;
  max-width: none !important;
  max-height: none !important;
  margin: 0 !important;
  transform-origin: 50% 50% !important;
  will-change: transform !important;
  touch-action: none !important;
}
#rokbot-vnc-cursor-layer {
  position: fixed !important;
  inset: 0 !important;
  pointer-events: none !important;
  z-index: 9999 !important;
  overflow: hidden !important;
}
#rokbot-vnc-virtual-cursor {
  position: absolute !important;
  left: 0 !important;
  top: 0 !important;
  width: 24px !important;
  height: 24px !important;
  pointer-events: none !important;
  transform: translate3d(-9999px, -9999px, 0) !important;
  filter: drop-shadow(0 1.5px 2.5px rgba(0, 0, 0, 0.72)) !important;
  transition: opacity 120ms ease !important;
}
#rokbot-vnc-hold-frame {
  position: fixed !important;
  left: 50% !important;
  top: 50% !important;
  transform-origin: 50% 50% !important;
  pointer-events: none !important;
  z-index: 9998 !important;
  display: none;
  object-fit: contain !important;
}
.rokbot-vnc-ripple {
  position: fixed !important;
  width: 28px !important;
  height: 28px !important;
  margin-left: -14px !important;
  margin-top: -14px !important;
  border-radius: 9999px !important;
  border: 2px solid rgba(59, 130, 246, 0.92) !important;
  background: rgba(59, 130, 246, 0.22) !important;
  pointer-events: none !important;
  transform: scale(0.4) !important;
  opacity: 0.95 !important;
  transition: transform 260ms cubic-bezier(0.22, 1, 0.36, 1), opacity 260ms ease-out !important;
}
.rokbot-vnc-ripple.watch {
  border-color: rgba(245, 158, 11, 0.95) !important;
  background: rgba(245, 158, 11, 0.24) !important;
}
#noVNC_control_bar_anchor,
#noVNC_hint_anchor,
#noVNC_control_bar_hint,
#noVNC_status,
#noVNC_transition,
#noVNC_connect_dlg {
  position: fixed !important;
  left: -9999px !important;
  top: -9999px !important;
  width: 1px !important;
  height: 1px !important;
  opacity: 0 !important;
  pointer-events: none !important;
  overflow: hidden !important;
}
#noVNC_credentials_dlg.noVNC_open,
#noVNC_password_dlg.noVNC_open,
#noVNC_credentials_dlg.noVNC_open *,
#noVNC_password_dlg.noVNC_open * {
  pointer-events: auto !important;
}
#noVNC_credentials_dlg.noVNC_open,
#noVNC_password_dlg.noVNC_open {
  z-index: 10000 !important;
}
</style>`;
