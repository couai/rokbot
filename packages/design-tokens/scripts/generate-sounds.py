#!/usr/bin/env python3
"""Synthesize original copyright-free short notification WAV sounds for RokBot."""

import math
import os
import struct
import wave

SAMPLE_RATE = 44100


def write_wav(path: str, samples: list[float]) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with wave.open(path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SAMPLE_RATE)
        frames = bytearray()
        for s in samples:
            clamped = max(-1.0, min(1.0, s))
            frames += struct.pack("<h", int(round(clamped * 32767.0)))
        wf.writeframes(bytes(frames))


def envelope(t: float, duration: float, attack: float = 0.006, decay: float = 10.0) -> float:
    if t < 0.0 or t > duration:
        return 0.0
    att = min(1.0, t / attack) if attack > 0 else 1.0
    rel_window = min(0.015, duration * 0.25)
    rel = 1.0 if t < duration - rel_window else max(0.0, (duration - t) / rel_window)
    return att * rel * math.exp(-decay * t)


def gen_open_blip(duration: float = 0.12) -> list[float]:
    n = int(SAMPLE_RATE * duration)
    out = []
    phase = 0.0
    for i in range(n):
        t = i / SAMPLE_RATE
        progress = t / duration
        freq = 540.0 + 320.0 * (progress ** 0.7)
        phase += 2.0 * math.pi * freq / SAMPLE_RATE
        env = math.sin(math.pi * progress) ** 0.8 * math.exp(-6.0 * t)
        sample = 0.45 * math.sin(phase) + 0.10 * math.sin(2.0 * phase)
        out.append(sample * env)
    return out


def gen_tick(duration: float = 0.045, base_freq: float = 1150.0) -> list[float]:
    n = int(SAMPLE_RATE * duration)
    out = []
    for i in range(n):
        t = i / SAMPLE_RATE
        env = envelope(t, duration, attack=0.0015, decay=68.0)
        sig = (
            0.55 * math.sin(2.0 * math.pi * base_freq * t)
            + 0.25 * math.sin(2.0 * math.pi * (base_freq * 2.15) * t)
            + 0.10 * math.sin(2.0 * math.pi * (base_freq * 3.4) * t)
        )
        out.append(sig * env)
    return out


def gen_double_tick(duration: float = 0.14) -> list[float]:
    n = int(SAMPLE_RATE * duration)
    out = [0.0] * n
    tick1 = gen_tick(duration=0.045, base_freq=1050.0)
    tick2 = gen_tick(duration=0.045, base_freq=1320.0)
    for i, s in enumerate(tick1):
        if i < n:
            out[i] += s * 0.9
    offset = int(0.068 * SAMPLE_RATE)
    for i, s in enumerate(tick2):
        if offset + i < n:
            out[offset + i] += s
    return out


def gen_chime_a(duration: float = 0.26) -> list[float]:
    # Gentle ascending fifth/third interval: C6 -> E6
    notes = [(0.0, 1046.50, 0.22), (0.065, 1318.51, 0.195)]
    n = int(SAMPLE_RATE * duration)
    out = [0.0] * n
    for start, freq, note_dur in notes:
        start_idx = int(start * SAMPLE_RATE)
        note_samples = int(note_dur * SAMPLE_RATE)
        for j in range(note_samples):
            idx = start_idx + j
            if idx >= n:
                break
            t = j / SAMPLE_RATE
            env = envelope(t, note_dur, attack=0.005, decay=11.0)
            sig = 0.38 * math.sin(2.0 * math.pi * freq * t) + 0.08 * math.sin(4.0 * math.pi * freq * t)
            out[idx] += sig * env
    return out


def gen_chime_b(duration: float = 0.32) -> list[float]:
    # Warm three-note triad chime: G5 -> B5 -> D6
    notes = [(0.0, 783.99, 0.22), (0.06, 987.77, 0.22), (0.12, 1174.66, 0.20)]
    n = int(SAMPLE_RATE * duration)
    out = [0.0] * n
    for start, freq, note_dur in notes:
        start_idx = int(start * SAMPLE_RATE)
        note_samples = int(note_dur * SAMPLE_RATE)
        for j in range(note_samples):
            idx = start_idx + j
            if idx >= n:
                break
            t = j / SAMPLE_RATE
            env = envelope(t, note_dur, attack=0.005, decay=10.5)
            sig = 0.34 * math.sin(2.0 * math.pi * freq * t) + 0.07 * math.sin(4.0 * math.pi * freq * t)
            out[idx] += sig * env
    return out


def main() -> None:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    sounds_dir = os.path.join(root, "assets", "sounds")
    write_wav(os.path.join(sounds_dir, "ping-1-open-blip.wav"), gen_open_blip())
    write_wav(os.path.join(sounds_dir, "ping-2-tick.wav"), gen_tick())
    write_wav(os.path.join(sounds_dir, "ping-3-double-tick.wav"), gen_double_tick())
    write_wav(os.path.join(sounds_dir, "ping-4-chime-a.wav"), gen_chime_a())
    write_wav(os.path.join(sounds_dir, "ping-5-chime-b.wav"), gen_chime_b())
    print(f"Generated 5 WAV files in {sounds_dir}")


if __name__ == "__main__":
    main()
