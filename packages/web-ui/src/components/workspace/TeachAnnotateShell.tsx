import React, { useEffect, useState } from 'react';
import { TeachAnnotationCanvas } from '@/components/chat/TeachAnnotationCanvas';
import { useSessionStore } from '@/stores/session-store';
import {
  getDesktopBridge,
  type DesktopTeachAnnotateState,
} from '@/transport/desktop-bridge';

/**
 * Full-screen transparent overlay shell for drawing arrows, rectangles, and freehand
 * pointers directly over live desktop apps during Teach-by-Demonstration.
 */
export const TeachAnnotateShell: React.FC = () => {
  const lang = useSessionStore((s) => s.lang);
  const [state, setState] = useState<DesktopTeachAnnotateState>({ visible: false });

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.classList.add('rok-transparent-shell');
    }
    const bridge = getDesktopBridge()?.teach;
    if (!bridge) return;
    void bridge.getAnnotateState().then(setState).catch(() => undefined);
    return bridge.onAnnotateStateChanged(setState);
  }, []);

  if (!state.visible) return null;

  return (
    <TeachAnnotationCanvas
      mode="overlay"
      lang={lang}
      title={state.title}
      onCancel={() => {
        void getDesktopBridge()?.teach?.closeAnnotate();
      }}
      onSubmit={(payload) => {
        void getDesktopBridge()?.teach?.submitAnnotation(payload);
      }}
    />
  );
};
