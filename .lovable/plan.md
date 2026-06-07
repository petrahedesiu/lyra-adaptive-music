## Goal
Replace the current session visual with a soothing, dark "emotional harp" centerpiece. Four vertical strings — Calm, Joy, Sadness, Tension — vibrate in real time to four FFT bands from the user's mic. Behind it, a Lovable-generated ambient video plays per dominant emotion and crossfades as the emotion shifts.

## Visual direction
- Dark theme: deep midnight base (`oklch(0.14 0.03 270)`), aurora accents (teal, gold, indigo, rose). Soft bloom, no harsh edges.
- Harp: 4 tall vertical strings rendered on a single canvas, centered. Each string has its own hue + thickness. Strings glow brighter as their band amplitude rises. A faint particle drift behind them reacts to overall energy. Breathing ball becomes a small "soundhole" orb at the bottom of the harp.
- Background: a full-bleed `<video>` element per emotion, crossfaded with opacity over ~1.2s. Heavy blur + dark overlay so it never competes with the harp.

## Audio mapping (frequency-banded)
- Already capture mic via `AudioContext`. Add a single `AnalyserNode` (fftSize 1024) tapping the mic stream.
- Each frame: read freq bin data, average into 4 bands:
  - Calm: 60–180 Hz (low warmth)
  - Sadness: 180–500 Hz
  - Joy: 500–2000 Hz
  - Tension: 2000–6000 Hz
- Smooth each band (exponential moving average, α≈0.2) → `amplitude[0..1]` per string.
- String vibration: sine standing wave, amplitude = band level, frequency = string's pitch, phase advances per frame. Render as a stroked path with ~80 segments. Brightness/glow scales with amplitude.
- Dominant emotion = argmax of smoothed bands (with hysteresis so it doesn't flicker). Drives which background video is visible.

## Per-emotion videos
- Generate 4 looping 10s ambient clips with `videogen--generate_video` (1080p, 16:9):
  - Calm — slow drifting teal mist over still water
  - Joy — warm golden particles floating up through soft light
  - Sadness — gentle indigo rain on a dark glass surface
  - Tension — deep crimson smoke curling slowly in shadow
- Save under `src/assets/harp/{emotion}.mp4`. Import as ES modules. Render 4 stacked `<video autoPlay loop muted playsInline>` elements; control visibility by animating opacity based on dominant emotion.

## Theme + UI changes (`src/styles.css`, `src/routes/index.tsx`)
- Default to dark palette (set on `<html class="dark">` via root route or update `:root` tokens to dark values for this app since it's a single-purpose experience).
- New tokens: `--harp-calm`, `--harp-joy`, `--harp-sadness`, `--harp-tension`, `--harp-bg`, `--harp-glow`.
- Replace the existing breathing-orb visual block in `src/routes/index.tsx` with a new `<EmotionalHarp>` component (new file `src/components/EmotionalHarp.tsx`) that owns canvas + videos + analyser hookup. It accepts the existing `analyser`/mic stream ref and the backend `state` (so a backend mood/energy hint can nudge the dominant emotion).
- Keep all existing WebSocket, affirmation overlay, transition telegraphing, and brain-reveal logic untouched.

## Files touched
- `src/components/EmotionalHarp.tsx` — new (canvas + videos + analyser logic).
- `src/routes/index.tsx` — swap visual, pass mic stream/analyser, darker layout.
- `src/styles.css` — dark base + harp tokens.
- `src/assets/harp/calm.mp4`, `joy.mp4`, `sadness.mp4`, `tension.mp4` — generated.

## Technical notes
- Reuse the existing `AudioContext`; do not create a second one (Safari limits).
- `requestAnimationFrame` loop in the component; cancel on unmount.
- Hysteresis: only switch dominant emotion if its smoothed band exceeds the current dominant by >15% for ≥10 frames.
- Respect `prefers-reduced-motion`: damp vibration amplitude by 60% and disable particles.
- Videos: `preload="auto"`, all four mounted from the start so crossfade is instant; muted to satisfy autoplay.

## Out of scope
- No changes to WebSocket protocol, affirmation playback, or brain-reveal screen.
- No backend changes.
