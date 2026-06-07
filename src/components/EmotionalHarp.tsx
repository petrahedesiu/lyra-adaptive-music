import { useEffect, useRef, useState } from "react";
import calmVideo from "@/assets/harp/calm.mp4.asset.json";
import joyVideo from "@/assets/harp/joy.mp4.asset.json";
import sadnessVideo from "@/assets/harp/sadness.mp4.asset.json";
import tensionVideo from "@/assets/harp/tension.mp4.asset.json";

type EmotionKey = "calm" | "joy" | "sadness" | "tension";

const STRINGS: {
  key: EmotionKey;
  label: string;
  color: string;
  glow: string;
  pitch: number;
  band: [number, number];
}[] = [
  { key: "calm",    label: "Calm",    color: "rgba(120, 220, 220, 0.95)", glow: "rgba(120, 220, 220, 0.55)", pitch: 0.7,  band: [60, 180] },
  { key: "joy",     label: "Joy",     color: "rgba(255, 210, 130, 0.95)", glow: "rgba(255, 200, 120, 0.55)", pitch: 1.1,  band: [500, 2000] },
  { key: "sadness", label: "Sadness", color: "rgba(160, 170, 255, 0.95)", glow: "rgba(140, 150, 240, 0.55)", pitch: 0.9,  band: [180, 500] },
  { key: "tension", label: "Tension", color: "rgba(255, 140, 160, 0.95)", glow: "rgba(255, 120, 150, 0.55)", pitch: 1.4,  band: [2000, 6000] },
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

      // Clear with subtle trail for soft glow accumulation
      ctx2d.globalCompositeOperation = "source-over";
      ctx2d.fillStyle = "rgba(8, 10, 22, 0.35)";
      ctx2d.fillRect(0, 0, w, h);

      // Top + bottom harp frame
      const padX = w * 0.18;
      const topY = h * 0.08;
      const botY = h * 0.92;
      const span = w - padX * 2;
      const stringSpacing = span / (STRINGS.length - 1);

      // Frame (subtle arcs)
      ctx2d.strokeStyle = "rgba(220, 215, 200, 0.18)";
      ctx2d.lineWidth = 1.2;
      ctx2d.beginPath();
      ctx2d.moveTo(padX - 10, topY);
      ctx2d.bezierCurveTo(w / 2, topY - h * 0.06, w / 2, topY - h * 0.06, w - padX + 10, topY);
      ctx2d.stroke();
      ctx2d.beginPath();
      ctx2d.moveTo(padX - 10, botY);
      ctx2d.lineTo(w - padX + 10, botY);
      ctx2d.stroke();

      // Draw strings
      ctx2d.globalCompositeOperation = "lighter";
      for (let i = 0; i < STRINGS.length; i++) {
        const s = STRINGS[i];
        const x = padX + stringSpacing * i;
        const amp = amps[i];
        const damp = reducedMotion ? 0.4 : 1;
        const maxAmp = (w * 0.05 + amp * w * 0.12) * damp;
        const segments = 90;
        const len = botY - topY;

        // Glow halo behind string scales with amplitude
        const halo = ctx2d.createLinearGradient(x, topY, x, botY);
        halo.addColorStop(0, "rgba(0,0,0,0)");
        halo.addColorStop(0.5, s.glow);
        halo.addColorStop(1, "rgba(0,0,0,0)");
        ctx2d.strokeStyle = halo;
        ctx2d.lineWidth = 6 + amp * 22;
        ctx2d.shadowColor = s.glow;
        ctx2d.shadowBlur = 18 + amp * 40;
        ctx2d.beginPath();
        for (let j = 0; j <= segments; j++) {
          const ty = j / segments;
          const y = topY + ty * len;
          // Standing wave envelope (zero at ends), with audio-driven amplitude
          const env = Math.sin(Math.PI * ty);
          const wave = Math.sin(t * (3.2 + s.pitch * 2.4) + ty * (5 + s.pitch * 3)) * env * maxAmp;
          const px = x + wave;
          if (j === 0) ctx2d.moveTo(px, y);
          else ctx2d.lineTo(px, y);
        }
        ctx2d.stroke();

        // Core string
        ctx2d.shadowBlur = 8 + amp * 18;
        ctx2d.strokeStyle = s.color;
        ctx2d.lineWidth = 1.4 + amp * 2.2;
        ctx2d.beginPath();
        for (let j = 0; j <= segments; j++) {
          const ty = j / segments;
          const y = topY + ty * len;
          const env = Math.sin(Math.PI * ty);
          const wave = Math.sin(t * (3.2 + s.pitch * 2.4) + ty * (5 + s.pitch * 3)) * env * maxAmp;
          const px = x + wave;
          if (j === 0) ctx2d.moveTo(px, y);
          else ctx2d.lineTo(px, y);
        }
        ctx2d.stroke();

        // Tuning peg / anchor dots
        ctx2d.shadowBlur = 0;
        ctx2d.fillStyle = s.color;
        ctx2d.beginPath();
        ctx2d.arc(x, topY, 3.5, 0, Math.PI * 2);
        ctx2d.arc(x, botY, 3.5, 0, Math.PI * 2);
        ctx2d.fill();

        // Label
        ctx2d.shadowBlur = 0;
        ctx2d.fillStyle = dominantRef.current === s.key
          ? "rgba(255,255,255,0.92)"
          : "rgba(220,220,235,0.45)";
        ctx2d.font = "500 10px ui-sans-serif, system-ui, sans-serif";
        ctx2d.textAlign = "center";
        ctx2d.fillText(s.label.toUpperCase(), x, botY + 22);
      }

      // Soundhole orb pulsing with overall energy (also distress hue)
      ctx2d.globalCompositeOperation = "lighter";
      const energy = amps.reduce((a, b) => a + b, 0) / amps.length;
      const orbR = 22 + energy * 60 + Math.sin(t * 1.4) * 3;
      const orbX = w / 2;
      const orbY = h * 0.55;
      const hue = 200 - distress * 160;
      const orbGrad = ctx2d.createRadialGradient(orbX, orbY, 0, orbX, orbY, orbR * 2.2);
      orbGrad.addColorStop(0, `hsla(${hue}, 85%, 75%, 0.55)`);
      orbGrad.addColorStop(0.5, `hsla(${hue + 20}, 80%, 55%, 0.18)`);
      orbGrad.addColorStop(1, "rgba(0,0,0,0)");
      ctx2d.fillStyle = orbGrad;
      ctx2d.beginPath();
      ctx2d.arc(orbX, orbY, orbR * 2.2, 0, Math.PI * 2);
      ctx2d.fill();

      ctx2d.shadowBlur = 0;
      ctx2d.globalCompositeOperation = "source-over";

      // suppress unused-var warnings for arousal (reserved for future use)
      void arousal;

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
