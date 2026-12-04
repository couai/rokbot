// Ensures voice-call microphone capture defaults to autoGainControl: true (matching
// direct dictation) when echoCancellation is enabled and autoGainControl is omitted.
function patchVoiceMicAgcInTarget(target) {
  const md = target?.navigator?.mediaDevices;
  if (!md || typeof md.getUserMedia !== 'function' || md.__rokbotVoiceAgcPatched) return false;
  md.__rokbotVoiceAgcPatched = true;
  const original = md.getUserMedia.bind(md);
  md.getUserMedia = function getUserMediaWithVoiceAgc(constraints) {
    if (
      constraints &&
      typeof constraints === 'object' &&
      constraints.audio &&
      typeof constraints.audio === 'object' &&
      !Array.isArray(constraints.audio) &&
      constraints.audio.echoCancellation === true &&
      constraints.audio.autoGainControl === undefined
    ) {
      return original({
        ...constraints,
        audio: { ...constraints.audio, autoGainControl: true },
      });
    }
    return original(constraints);
  };
  return true;
}

const VOICE_MIC_AGC_SCRIPT = `(() => {
  (${patchVoiceMicAgcInTarget.toString()})(globalThis);
})();`;

if (typeof process !== 'undefined' && process.versions?.electron && typeof window !== 'undefined' && window === window.top) {
  try {
    const { webFrame } = require('electron');
    if (webFrame && typeof webFrame.executeJavaScript === 'function') {
      void Promise.resolve(webFrame.executeJavaScript(VOICE_MIC_AGC_SCRIPT)).catch(() => {});
    }
  } catch {}
}

module.exports = { VOICE_MIC_AGC_SCRIPT, patchVoiceMicAgcInTarget };
