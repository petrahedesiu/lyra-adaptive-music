import { useEffect, useRef, useState } from "react";
import calmVideo from "@/assets/harp/calm.mp4.asset.json";
import joyVideo from "@/assets/harp/joy.mp4.asset.json";
import sadnessVideo from "@/assets/harp/sadness.mp4.asset.json";
import tensionVideo from "@/assets/harp/tension.mp4.asset.json";

type EmotionKey = "calm" | "joy" | "sadness" | "tension";

const STRING_COLOR = "rgba(255,255,255,0.85)";
const STRING_GLOW = "rgba(255,255,255,0.18)";
const STRINGS: {
  key: EmotionKey;
  label: string;
  pitch: number;
  band: [number, number];
}[] = [
  { key: "calm",    label: "Calm",    pitch: 0.7, band: [60, 180] },
  { key: "joy",     label: "Joy",     pitch: 1.1, band: [500, 2000] },
  { key: "sadness", label: "Sadness", pitch: 0.9, band: [180, 500] },
  { key: "tension", label: "Tension", pitch: 1.4, band: [2000, 6000] },
];

const VIDEOS: Record<EmotionKey, string> = {
  calm: calmVideo.url,
  joy: joyVideo.url,
  sadness: sadnessVideo.url,
  tension: tensionVideo.url,
};

type Props = {
  streamRef: React.MutableRefObject<MediaStream | null>;
  audioCtxRef: React.MutableRefObject<AudioContext | null>;
  distress: number;
  arousal: number;
  active: boolean;
};

export function EmotionalHarp({ streamRef, audioCtxRef, distress, arousal, active }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const freqDataRef = useRef<Uint8Array<ArrayBuffer> | null>(null);
  const ampsRef = useRef<number[]>([0, 0, 0, 0]);
  const dominantRef = useRef<EmotionKey>("calm");
  const dominantHoldRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const [dominant, setDominant] = useState<EmotionKey>("calm");

  const reducedMotion = typeof window !== "undefined"
    && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // Wire up analyser when stream + ctx become available
  useEffect(() => {
    if (!active) return;
    const tryConnect = () => {
      const ctx = audioCtxRef.current;
      const stream = streamRef.current;
      if (!ctx || !stream || analyserRef.current) return;
      try {
        const src = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.6;
        src.connect(analyser);
        analyserRef.current = analyser;
        sourceNodeRef.current = src;
        freqDataRef.current = new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount));
      } catch (e) {
        console.warn("[harp] analyser hookup failed", e);
      }
    };
    tryConnect();
    const id = setInterval(tryConnect, 300);
    return () => clearInterval(id);
  }, [active, audioCtxRef, streamRef]);

  // Animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx2d = canvas.getContext("2d");
    if (!ctx2d) return;

    let t0 = performance.now();

    function resize() {
      if (!canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      canvas.width = Math.floor(rect.width * dpr);
      canvas.height = Math.floor(rect.height * dpr);
      ctx2d!.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const w = rect.width;
      const h = rect.height;
      const now = performance.now();
      const t = (now - t0) / 1000;

      // Read audio
      const analyser = analyserRef.current;
      const data = freqDataRef.current;
      const audioCtx = audioCtxRef.current;
      const amps = ampsRef.current;

      if (analyser && data && audioCtx) {
        analyser.getByteFrequencyData(data);
        const sampleRate = audioCtx.sampleRate;
        const binHz = sampleRate / analyser.fftSize;
        for (let i = 0; i < STRINGS.length; i++) {
          const [lo, hi] = STRINGS[i].band;
          const i0 = Math.max(0, Math.floor(lo / binHz));
          const i1 = Math.min(data.length - 1, Math.ceil(hi / binHz));
          let sum = 0;
          for (let k = i0; k <= i1; k++) sum += data[k];
          const avg = sum / Math.max(1, i1 - i0 + 1) / 255; // 0..1
          // Exponential smoothing
          amps[i] = amps[i] * 0.78 + avg * 0.22;
        }
      } else {
        // Ambient idle pulse so the harp breathes even before mic kicks in
        const ambient = 0.05 + 0.04 * Math.sin(t * 0.8);
        for (let i = 0; i < amps.length; i++) {
          amps[i] = amps[i] * 0.9 + ambient * 0.1;
        }
      }

      // Determine dominant emotion with hysteresis
      let maxI = 0;
      for (let i = 1; i < amps.length; i++) if (amps[i] > amps[maxI]) maxI = i;
      const candidate = STRINGS[maxI].key;
      if (candidate !== dominantRef.current) {
        dominantHoldRef.current += 1;
        if (dominantHoldRef.current > 12 && amps[maxI] > 0.06) {
          dominantRef.current = candidate;
          dominantHoldRef.current = 0;
          setDominant(candidate);
        }
      } else {
        dominantHoldRef.current = 0;
      }

      // Clear fully — plain crisp white lines, no glow trails
      ctx2d.globalCompositeOperation = "source-over";
      ctx2d.clearRect(0, 0, w, h);

      // Top + bottom harp frame
      const padX = w * 0.18;
      const topY = h * 0.08;
      const botY = h * 0.92;
      const span = w - padX * 2;
      const stringSpacing = span / (STRINGS.length - 1);

      // Draw strings — plain white, very mild vibration
      for (let i = 0; i < STRINGS.length; i++) {
        const s = STRINGS[i];
        const x = padX + stringSpacing * i;
        const amp = amps[i];
        const damp = reducedMotion ? 0.3 : 1;
        // Much smaller vibration: max ~6px + tiny audio response
        const maxAmp = (2 + amp * 6) * damp;
        const segments = 60;
        const len = botY - topY;

        // Single plain white stroke
        ctx2d.shadowColor = STRING_GLOW;
        ctx2d.shadowBlur = 4;
        ctx2d.strokeStyle = STRING_COLOR;
        ctx2d.lineWidth = 1;
        ctx2d.beginPath();
        for (let j = 0; j <= segments; j++) {
          const ty = j / segments;
          const y = topY + ty * len;
          const env = Math.sin(Math.PI * ty);
          const wave = Math.sin(t * (1.6 + s.pitch * 0.8) + ty * (4 + s.pitch * 2)) * env * maxAmp;
          const px = x + wave;
          if (j === 0) ctx2d.moveTo(px, y);
          else ctx2d.lineTo(px, y);
        }
        ctx2d.stroke();

        // Tiny anchor dots
        ctx2d.shadowBlur = 0;
        ctx2d.fillStyle = STRING_COLOR;
        ctx2d.beginPath();
        ctx2d.arc(x, topY, 2, 0, Math.PI * 2);
        ctx2d.arc(x, botY, 2, 0, Math.PI * 2);
        ctx2d.fill();

        // Label
        ctx2d.fillStyle = dominantRef.current === s.key
          ? "rgba(255,255,255,0.85)"
          : "rgba(255,255,255,0.35)";
        ctx2d.font = "500 10px ui-sans-serif, system-ui, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.fillText(s.label.toUpperCase(), x, botY + 22);
      }

      void arousal;
      void distress;

      rafRef.current = requestAnimationFrame(draw);
    };

    rafRef.current = requestAnimationFrame(draw);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      ro.disconnect();
    };
  }, [audioCtxRef, distress, arousal, reducedMotion]);

  // Cleanup analyser graph on unmount
  useEffect(() => {
    return () => {
      try { sourceNodeRef.current?.disconnect(); } catch {}
      try { analyserRef.current?.disconnect(); } catch {}
      analyserRef.current = null;
      sourceNodeRef.current = null;
    };
  }, []);

  return (
    <div className="relative w-full h-full overflow-hidden rounded-3xl">
      {/* Background videos (all mounted, crossfade by opacity) */}
      <div className="absolute inset-0 -z-10">
        {(Object.keys(VIDEOS) as EmotionKey[]).map((k) => (
          <video
            key={k}
            src={VIDEOS[k]}
            autoPlay
            loop
            muted
            playsInline
            preload="auto"
            className="absolute inset-0 w-full h-full object-cover transition-opacity duration-[1400ms] ease-in-out"
            style={{
              opacity: dominant === k ? 0.7 : 0,
              filter: "blur(14px) saturate(1.05)",
              transform: "scale(1.08)",
            }}
          />
        ))}
        <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(8,10,22,0.35),rgba(4,6,16,0.85))]" />
      </div>

      <canvas
        ref={canvasRef}
        className="relative w-full h-full"
        aria-label="Emotional harp visualization"
      />
    </div>
  );
}
