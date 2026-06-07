import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Lifeline — a calming companion while you wait" },
      { name: "description", content: "A live, voice-guided wellness session with adaptive music and gentle affirmations." },
      { property: "og:title", content: "Lifeline" },
      { property: "og:description", content: "A gentle wellness companion for your day." },
    ],
  }),
  component: Index,
});

const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4bHlzZ2FjaXp3bWVjZ2JoanpzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA4MzM5MTgsImV4cCI6MjA5NjQwOTkxOH0.EFzw1i63ITG07LESKe_C1_0s5Uq4bPWMRH76az91cGs";
const ENDPOINT = "https://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session";
const WS_ENDPOINT = `wss://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session-live?apikey=${SUPABASE_ANON_KEY}`;
const CHUNK_MS = 6000;
const PING_MS = 20000;
const MAX_RECONNECT = 3;

type SessionResult = {
  transcript: string;
  state: { arousal: number; valence: number; distress: number };
  bpm: number;
  musicUrl: string;
  affirmations: string[];
};

type LiveState = { arousal: number; valence: number; distress: number };
type Phase = "idle" | "live" | "loading" | "result" | "error";

function moodFromDistress(d: number): { word: string; gradient: string } {
  if (d >= 0.66) return { word: "tense", gradient: "var(--tense-gradient)" };
  if (d >= 0.33) return { word: "stirring", gradient: "var(--calm-gradient)" };
  return { word: "settled", gradient: "var(--settled-gradient)" };
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  let binary = "";
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function Index() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<SessionResult | null>(null);
  const [liveState, setLiveState] = useState<LiveState>({ arousal: 0.5, valence: 0.5, distress: 0.3 });
  const [affirmation, setAffirmation] = useState<string>("");
  const [transcript, setTranscript] = useState<string>("");
  const [connected, setConnected] = useState(false);
  const [elapsed, setElapsed] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectsRef = useRef(0);
  const closedByUserRef = useRef(false);
  const pingTimerRef = useRef<number | null>(null);
  const elapsedTimerRef = useRef<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const mimeRef = useRef<string>("audio/webm");
  const lastBlobRef = useRef<Blob | null>(null);
  const lastChunksRef = useRef<Blob[]>([]);

  // Music crossfade audio elements
  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioRef = useRef<"A" | "B">("A");
  const currentSegmentRef = useRef<{ url: string; durationMs: number; crossfadeMs: number } | null>(null);
  const segmentTimerRef = useRef<number | null>(null);
  const affirmationAudioRef = useRef<HTMLAudioElement | null>(null);
  const baseVolumeRef = useRef(0.85);

  useEffect(() => {
    return () => {
      teardownAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function teardownAll() {
    closedByUserRef.current = true;
    try { wsRef.current?.close(); } catch {}
    wsRef.current = null;
    if (pingTimerRef.current) window.clearInterval(pingTimerRef.current);
    if (elapsedTimerRef.current) window.clearInterval(elapsedTimerRef.current);
    if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
    if (segmentTimerRef.current) window.clearTimeout(segmentTimerRef.current);
    try { mediaRecorderRef.current?.stop(); } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    [audioARef.current, audioBRef.current, affirmationAudioRef.current].forEach((a) => {
      if (a) { try { a.pause(); } catch {} }
    });
  }

  async function startLiveSession() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      mimeRef.current = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";
      closedByUserRef.current = false;
      reconnectsRef.current = 0;
      setPhase("live");
      setElapsed(0);
      elapsedTimerRef.current = window.setInterval(() => setElapsed((s) => s + 1), 1000);
      startRecorderLoop();
      openSocket();
    } catch (err) {
      console.error(err);
      setPhase("error");
    }
  }

  function startRecorderLoop() {
    if (!streamRef.current) return;
    const mime = mimeRef.current;
    const rec = new MediaRecorder(
      streamRef.current,
      mime ? { mimeType: mime } : undefined,
    );
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = async () => {
      if (chunks.length === 0) return;
      const blob = new Blob(chunks, { type: mime || "audio/webm" });
      lastBlobRef.current = blob;
      lastChunksRef.current = [...lastChunksRef.current.slice(-2), blob];
      try {
        const b64 = await blobToBase64(blob);
        const ws = wsRef.current;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "audio", data: b64 }));
        }
      } catch (e) {
        console.error("chunk send failed", e);
      }
    };
    rec.start();
    mediaRecorderRef.current = rec;
    restartTimerRef.current = window.setTimeout(() => {
      try { rec.stop(); } catch {}
      if (!closedByUserRef.current && streamRef.current) startRecorderLoop();
    }, CHUNK_MS);
  }

  function openSocket() {
    if (closedByUserRef.current) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(WS_ENDPOINT);
    } catch (e) {
      console.error("ws ctor failed", e);
      scheduleReconnect();
      return;
    }
    wsRef.current = ws;
    ws.onopen = () => {
      console.log("[ws] open");
      setConnected(true);
      reconnectsRef.current = 0;
      if (pingTimerRef.current) window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
      }, PING_MS);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : "");
        handleServerMessage(msg);
      } catch (e) {
        console.warn("[ws] non-json", ev.data);
      }
    };
    ws.onerror = (e) => console.warn("[ws] error", e);
    ws.onclose = () => {
      console.log("[ws] close");
      setConnected(false);
      if (pingTimerRef.current) window.clearInterval(pingTimerRef.current);
      if (closedByUserRef.current) return;
      scheduleReconnect();
    };
  }

  function scheduleReconnect() {
    reconnectsRef.current += 1;
    if (reconnectsRef.current > MAX_RECONNECT) {
      console.warn("[ws] giving up, falling back to one-shot");
      void fallbackOneShot();
      return;
    }
    const delay = 500 * Math.pow(2, reconnectsRef.current - 1);
    window.setTimeout(() => openSocket(), delay);
  }

  async function fallbackOneShot() {
    const blob = lastBlobRef.current
      ?? (lastChunksRef.current.length
        ? new Blob(lastChunksRef.current, { type: mimeRef.current || "audio/webm" })
        : null);
    if (!blob) {
      setPhase("error");
      return;
    }
    // Stop streaming
    closedByUserRef.current = true;
    try { mediaRecorderRef.current?.stop(); } catch {}
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setPhase("loading");
    try {
      const form = new FormData();
      form.append("file", blob, "checkin.webm");
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          apikey: SUPABASE_ANON_KEY,
        },
        body: form,
      });
      if (!res.ok) throw new Error(`Request failed: ${res.status}`);
      const data = (await res.json()) as SessionResult;
      // Stop any playing music
      [audioARef.current, audioBRef.current].forEach((a) => { if (a) { try { a.pause(); } catch {} } });
      setResult(data);
      setPhase("result");
    } catch (err) {
      console.error(err);
      setPhase("error");
    }
  }

  function handleServerMessage(msg: any) {
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "ready":
        console.log("[ws] ready");
        break;
      case "state":
        setLiveState({
          arousal: clamp01(msg.arousal),
          valence: clamp01(msg.valence),
          distress: clamp01(msg.distress),
        });
        break;
      case "segment":
        void playSegment(msg);
        break;
      case "affirmation":
        void playAffirmation(msg);
        break;
      case "transcript":
        if (typeof msg.text === "string") setTranscript(msg.text);
        break;
      case "error":
        console.warn("[ws] server error:", msg.message);
        break;
      default:
        console.log("[ws] msg", msg);
    }
  }

  async function playSegment(seg: {
    url: string;
    durationMs: number;
    crossfadeMs: number;
    seq?: number;
  }) {
    const incomingKey = activeAudioRef.current === "A" ? "B" : "A";
    const current = activeAudioRef.current === "A" ? audioARef.current : audioBRef.current;
    const next = incomingKey === "A" ? audioARef.current : audioBRef.current;
    if (!next) return;

    next.src = seg.url;
    next.loop = false;
    next.volume = 0;
    try { await next.play(); } catch (e) { console.warn("autoplay blocked", e); }

    const crossfade = Math.max(200, seg.crossfadeMs ?? 2000);
    const base = baseVolumeRef.current;
    const steps = 20;
    const stepMs = crossfade / steps;
    for (let i = 1; i <= steps; i++) {
      await wait(stepMs);
      const t = i / steps;
      next.volume = Math.min(1, base * t);
      if (current && !current.paused) current.volume = Math.max(0, base * (1 - t));
    }
    if (current) { try { current.pause(); } catch {} }
    activeAudioRef.current = incomingKey;
    currentSegmentRef.current = { url: seg.url, durationMs: seg.durationMs, crossfadeMs: crossfade };

    // If no new segment arrives before end, loop
    if (segmentTimerRef.current) window.clearTimeout(segmentTimerRef.current);
    const loopAt = Math.max(500, seg.durationMs - 200);
    segmentTimerRef.current = window.setTimeout(() => {
      if (activeAudioRef.current === incomingKey && next) {
        next.loop = true;
        if (next.paused) { try { void next.play(); } catch {} }
      }
    }, loopAt);
  }

  async function playAffirmation(a: { text?: string; audioUrl?: string | null }) {
    if (a.text) setAffirmation(a.text);
    const base = baseVolumeRef.current;
    const active = activeAudioRef.current === "A" ? audioARef.current : audioBRef.current;
    // duck ~6dB ≈ 0.5
    if (active) await fadeVolume(active, active.volume, base * 0.5, 250);
    try {
      if (a.audioUrl) {
        const el = affirmationAudioRef.current ?? new Audio();
        affirmationAudioRef.current = el;
        el.src = a.audioUrl;
        el.volume = 1;
        await new Promise<void>((resolve) => {
          el.onended = () => resolve();
          el.onerror = () => resolve();
          el.play().catch(() => resolve());
        });
      } else if (a.text && "speechSynthesis" in window) {
        await new Promise<void>((resolve) => {
          const u = new SpeechSynthesisUtterance(a.text);
          u.rate = 0.95; u.pitch = 1.0;
          u.onend = () => resolve();
          u.onerror = () => resolve();
          window.speechSynthesis.speak(u);
        });
      } else {
        await wait(2500);
      }
    } finally {
      if (active) await fadeVolume(active, active.volume, base, 400);
      // Let the affirmation linger then fade
      window.setTimeout(() => setAffirmation((cur) => (cur === a.text ? "" : cur)), 6000);
    }
  }

  function endSession() {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "bye" })); } catch {}
    }
    teardownAll();
    closedByUserRef.current = true;
    setPhase("idle");
    setAffirmation("");
    setTranscript("");
    setConnected(false);
  }

  function reset() {
    teardownAll();
    closedByUserRef.current = false;
    setResult(null);
    setAffirmation("");
    setTranscript("");
    setElapsed(0);
    setPhase("idle");
  }

  function retry() {
    reset();
    void startLiveSession();
  }

  const liveMood = moodFromDistress(liveState.distress);
  const mood = result ? moodFromDistress(result.state.distress) : null;
  const bgStyle =
    phase === "result" && mood
      ? { background: mood.gradient }
      : phase === "live"
      ? { background: liveMood.gradient }
      : { background: "var(--calm-gradient)" };

  return (
    <main
      className="flex min-h-screen items-center justify-center px-4 py-8 bg-neutral-950 transition-[background] duration-[2000ms]"
    >
      <PhoneFrame bgStyle={bgStyle}>
        {phase === "idle" && <IdleView onStart={startLiveSession} />}
        {phase === "live" && (
          <LiveView
            state={liveState}
            elapsed={elapsed}
            affirmation={affirmation}
            transcript={transcript}
            connected={connected}
            onEnd={endSession}
          />
        )}
        {phase === "loading" && <LoadingView />}
        {phase === "result" && result && mood && (
          <ResultView result={result} mood={mood} onReset={reset} />
        )}
        {phase === "error" && <ErrorView onRetry={retry} onReset={reset} />}
      </PhoneFrame>
      {/* Hidden audio elements for music crossfade — kept mounted across phase changes */}
      <audio ref={audioARef} preload="auto" playsInline />
      <audio ref={audioBRef} preload="auto" playsInline />
    </main>
  );
}

function clamp01(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

function wait(ms: number) {
  return new Promise<void>((r) => window.setTimeout(r, ms));
}

async function fadeVolume(el: HTMLAudioElement, from: number, to: number, ms: number) {
  const steps = 12;
  const stepMs = ms / steps;
  for (let i = 1; i <= steps; i++) {
    await wait(stepMs);
    el.volume = Math.max(0, Math.min(1, from + (to - from) * (i / steps)));
  }
}

function PhoneFrame({
  children,
  bgStyle,
}: {
  children: React.ReactNode;
  bgStyle: React.CSSProperties;
}) {
  const [time, setTime] = useState<string>("");
  useEffect(() => {
    setTime(formatClock(new Date()));
    const id = window.setInterval(() => setTime(formatClock(new Date())), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <div className="relative w-full max-w-[400px] aspect-[9/19] rounded-[3rem] bg-neutral-900 p-3 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.6)] ring-1 ring-white/10">
      <div
        className="relative h-full w-full overflow-hidden rounded-[2.5rem] transition-[background] duration-[2000ms] ease-in-out"
        style={bgStyle}
      >
        {/* Status bar */}
        <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-between px-7 pt-3 text-[11px] font-semibold text-foreground/80">
          <span className="tabular-nums" suppressHydrationWarning>{time}</span>
          <div className="absolute left-1/2 top-2 h-6 w-28 -translate-x-1/2 rounded-full bg-neutral-900" />
          <div className="flex items-center gap-1">
            <span>•••</span>
            <span>📶</span>
            <span>🔋</span>
          </div>
        </div>
        <div className="relative h-full w-full pt-10 pb-6 px-5 flex flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}

function formatClock(d: Date) {
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function IdleView({ onStart }: { onStart: () => void }) {
  return (
    <div className="flex h-full flex-col items-center text-center">
      <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
        Lifeline · Mental Health Support
      </p>
      <h1 className="mt-2 text-2xl font-light text-foreground">
        You're in the waiting room
      </h1>
      <p className="mt-1 text-xs text-muted-foreground">
        A counselor will be with you shortly. While you wait, stay company with a calming session.
      </p>

      <div className="mt-8 flex flex-col items-center gap-3">
        <div className="relative h-28 w-28">
          <span className="absolute inset-0 rounded-full bg-primary/20 animate-ping" />
          <span className="absolute inset-2 rounded-full bg-primary/30 animate-ping [animation-delay:300ms]" />
          <div className="relative h-full w-full rounded-full bg-primary/90 flex items-center justify-center text-primary-foreground text-2xl">
            ☎
          </div>
        </div>
        <p className="text-xs text-muted-foreground">Connecting…</p>
      </div>

      <div className="mt-auto w-full space-y-4">
        <div className="rounded-2xl bg-card/60 backdrop-blur-md border border-white/40 p-4 text-left">
          <p className="text-[10px] uppercase tracking-[0.25em] text-muted-foreground">
            While you wait
          </p>
          <p className="mt-1 text-sm text-foreground/90 leading-snug">
            Begin a live session. We'll listen gently and weave music and a few
            kind words around you until your counselor arrives.
          </p>
        </div>
        <button
          onClick={onStart}
          className="w-full rounded-full bg-primary py-4 text-primary-foreground text-sm font-medium shadow-[0_10px_40px_-10px_oklch(0.62_0.11_250)] hover:scale-[1.02] transition-transform"
        >
          🎙  Begin calming session
        </button>
      </div>
    </div>
  );
}

function LiveView({
  state,
  elapsed,
  affirmation,
  transcript,
  connected,
  onEnd,
}: {
  state: LiveState;
  elapsed: number;
  affirmation: string;
  transcript: string;
  connected: boolean;
  onEnd: () => void;
}) {
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");

  // Breathing: slower when calmer (low arousal & low distress)
  const breathSec = 3 + (1 - state.arousal) * 5; // 3s..8s
  // Size: larger when calmer
  const size = 140 + (1 - state.distress) * 80; // 140..220
  // Hue: shift with distress (cool when settled → warm when tense)
  const hue = Math.round(220 - state.distress * 200); // 220→20
  const ball = `radial-gradient(circle at 35% 30%, oklch(0.92 0.08 ${hue} / 0.95), oklch(0.55 0.18 ${hue} / 0.85) 60%, oklch(0.35 0.12 ${hue} / 0.7))`;

  return (
    <div className="flex h-full flex-col items-center text-center">
      <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
        Live session
      </p>
      <div className="mt-1 flex items-center gap-2 text-[10px] text-muted-foreground">
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            connected ? "bg-emerald-500 animate-pulse" : "bg-amber-500"
          }`}
        />
        <span>{connected ? "listening softly" : "reconnecting…"}</span>
        <span>·</span>
        <span className="tabular-nums">{mm}:{ss}</span>
      </div>

      <div className="mt-8 flex-1 flex items-center justify-center">
        <div
          className="rounded-full shadow-[0_20px_60px_-15px_rgba(0,0,0,0.4)]"
          style={{
            width: size,
            height: size,
            background: ball,
            animation: `breathe ${breathSec}s ease-in-out infinite`,
            transition: "width 2s ease, height 2s ease, background 2s ease",
          }}
        />
      </div>

      <div className="min-h-[64px] w-full px-3">
        <p
          key={affirmation}
          className={`text-base font-light leading-snug text-foreground/90 transition-opacity duration-700 ${
            affirmation ? "opacity-100" : "opacity-0"
          }`}
        >
          {affirmation || "\u00A0"}
        </p>
      </div>

      {transcript && (
        <p className="text-[10px] italic text-muted-foreground/70 line-clamp-2 px-2">
          "{transcript}"
        </p>
      )}

      <button
        onClick={onEnd}
        className="mt-4 rounded-full bg-destructive/90 px-6 py-3 text-destructive-foreground text-sm font-medium shadow-[0_10px_30px_-5px_rgba(220,40,40,0.4)] hover:scale-[1.02] transition-transform"
      >
        End session
      </button>

      <style>{`
        @keyframes breathe {
          0%, 100% { transform: scale(0.92); filter: brightness(0.95); }
          50% { transform: scale(1.08); filter: brightness(1.05); }
        }
      `}</style>
    </div>
  );
}

function LoadingView() {
  return (
    <div className="flex h-full flex-col items-center justify-center text-center gap-6">
      <div className="flex gap-2">
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="h-3 w-3 rounded-full bg-primary/70 animate-pulse"
            style={{ animationDelay: `${i * 200}ms`, animationDuration: "1.4s" }}
          />
        ))}
      </div>
      <p className="text-base text-muted-foreground font-light">Holding space for you…</p>
    </div>
  );
}

function ResultView({
  result,
  mood,
  onReset,
}: {
  result: SessionResult;
  mood: { word: string; gradient: string };
  onReset: () => void;
}) {
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  function togglePlay() {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play();
    } else {
      el.pause();
    }
  }

  return (
    <div className="flex h-full flex-col text-center animate-in fade-in duration-1000 overflow-y-auto">
      <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
        You sound {mood.word}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">Still in queue · stay on the line</p>

      <div className="mt-6 space-y-3">
        {result.affirmations.map((line, i) => (
          <p key={i} className="text-lg font-light leading-snug text-foreground">
            {line}
          </p>
        ))}
      </div>

      <div className="mt-6 rounded-2xl bg-card/60 backdrop-blur-md border border-white/40 p-4">
        <button
          onClick={togglePlay}
          className="w-full rounded-full bg-primary py-3 text-primary-foreground text-sm font-medium shadow-[0_8px_30px_-10px_oklch(0.62_0.11_250)]"
        >
          {playing ? "❚❚  Pause calming track" : "▶  Play calming track"}
        </button>
        <audio
          ref={audioRef}
          src={result.musicUrl}
          controls
          className="mt-3 w-full opacity-70"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
        />
      </div>

      <div className="mt-4 rounded-2xl bg-card/40 backdrop-blur-md border border-white/30 p-3 text-left">
        <p className="text-[10px] uppercase tracking-[0.25em] text-muted-foreground">
          What I heard
        </p>
        <p className="mt-1 text-xs leading-relaxed text-foreground/80 italic">
          "{result.transcript}"
        </p>
      </div>

      <button
        onClick={onReset}
        className="mt-auto pt-4 text-xs text-muted-foreground underline-offset-4 hover:underline"
      >
        Share again
      </button>
    </div>
  );
}

function ErrorView({ onRetry, onReset }: { onRetry: () => void; onReset: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center text-center gap-6 px-2">
      <p className="text-base font-light text-foreground">
        The line dropped. Let's reconnect.
      </p>
      <div className="flex flex-col gap-2 w-full">
        <button
          onClick={onRetry}
          className="w-full rounded-full bg-primary py-3 text-primary-foreground text-sm font-medium"
        >
          Try again
        </button>
        <button
          onClick={onReset}
          className="w-full rounded-full border border-border py-3 text-foreground text-sm font-medium"
        >
          Start over
        </button>
      </div>
    </div>
  );
}
