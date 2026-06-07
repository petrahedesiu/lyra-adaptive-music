import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Lifeline — a moment to breathe" },
      { name: "description", content: "A live, adaptive wellness session that listens and responds in your own voice." },
      { property: "og:title", content: "Lifeline · Live Session" },
      { property: "og:description", content: "A gentle wellness companion for your day." },
    ],
  }),
  component: Index,
});

const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4bHlzZ2FjaXp3bWVjZ2JoanpzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA4MzM5MTgsImV4cCI6MjA5NjQwOTkxOH0.EFzw1i63ITG07LESKe_C1_0s5Uq4bPWMRH76az91cGs";
const ENDPOINT = "https://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session";
const WS_URL = `wss://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session-live?apikey=${SUPABASE_ANON_KEY}`;

type EmotionalState = { arousal: number; valence: number; distress: number };
type SessionResult = {
  transcript: string;
  state: EmotionalState;
  bpm: number;
  musicUrl: string;
  affirmations: string[];
};
type Phase = "idle" | "live" | "fallback-loading" | "fallback-result" | "error";
type ServerMsg =
  | { type: "ready" }
  | ({ type: "state" } & EmotionalState)
  | { type: "transition"; reason: string; distress: number; crossfadeMs: number }
  | {
      type: "segment";
      url: string;
      bpm: number;
      seq: number;
      durationMs: number;
      crossfadeMs: number;
      transition: "scheduled" | "mood_shift";
    }
  | { type: "voice"; status: "cloned" }
  | {
      type: "affirmation";
      text: string;
      audioUrl: string | null;
      voice: "user" | "default";
    }
  | { type: "transcript"; text: string }
  | { type: "error"; message: string };

function moodFromDistress(d: number): { word: string; gradient: string } {
  if (d >= 0.66) return { word: "tense", gradient: "var(--tense-gradient)" };
  if (d >= 0.33) return { word: "stirring", gradient: "var(--calm-gradient)" };
  return { word: "settled", gradient: "var(--settled-gradient)" };
}

function Index() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [state, setEmotional] = useState<EmotionalState>({
    arousal: 0.4,
    valence: 0.5,
    distress: 0.3,
  });
  const [affirmation, setAffirmation] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<string | null>(null);
  const [voiceCloned, setVoiceCloned] = useState(false);
  const [transitioning, setTransitioning] = useState(false);
  const [connStatus, setConnStatus] = useState<"connecting" | "live" | "reconnecting" | "offline">("connecting");
  const [fallback, setFallback] = useState<SessionResult | null>(null);

  // Refs
  const wsRef = useRef<WebSocket | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const musicGainRef = useRef<GainNode | null>(null);
  const audioARef = useRef<HTMLAudioElement | null>(null);
  const audioBRef = useRef<HTMLAudioElement | null>(null);
  const activePlayerRef = useRef<"A" | "B">("A");
  const currentSegmentRef = useRef<{ durationMs: number; startedAt: number; crossfadeMs: number; url: string } | null>(null);
  const pendingSegmentRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const pingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastChunkRef = useRef<Blob | null>(null);
  const affirmationAudioRef = useRef<HTMLAudioElement | null>(null);
  const affirmationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aliveRef = useRef(true);

  // Cleanup
  useEffect(() => {
    return () => {
      aliveRef.current = false;
      teardown();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function teardown() {
    try { wsRef.current?.close(); } catch {}
    wsRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    try { recorderRef.current?.stop(); } catch {}
    recorderRef.current = null;
    if (pingTimerRef.current) clearInterval(pingTimerRef.current);
    pingTimerRef.current = null;
    if (pendingSegmentRef.current) clearTimeout(pendingSegmentRef.current);
    pendingSegmentRef.current = null;
    if (affirmationTimerRef.current) clearTimeout(affirmationTimerRef.current);
    [audioARef.current, audioBRef.current, affirmationAudioRef.current].forEach((el) => {
      if (el) { try { el.pause(); } catch {} }
    });
  }

  async function startSession() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      // Audio context for music ducking via gain
      const Ctx = window.AudioContext || (window as any).webkitAudioContext;
      const ctx = new Ctx();
      audioCtxRef.current = ctx;
      const gain = ctx.createGain();
      gain.gain.value = 1;
      gain.connect(ctx.destination);
      musicGainRef.current = gain;

      // Build hidden audio elements and route through gain
      [audioARef.current, audioBRef.current].forEach((el) => {
        if (!el) return;
        try {
          const src = ctx.createMediaElementSource(el);
          src.connect(gain);
        } catch {}
        el.crossOrigin = "anonymous";
        el.volume = 1;
      });

      setPhase("live");
      connectWS();
      startRecorder();
    } catch (err) {
      console.error("[session] mic failed", err);
      setPhase("error");
    }
  }

  function startRecorder() {
    const stream = streamRef.current;
    if (!stream) return;
    try { recorderRef.current?.stop(); } catch {}
    const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorderRef.current = rec;
    rec.ondataavailable = async (e) => {
      if (!e.data || e.data.size === 0) return;
      lastChunkRef.current = e.data;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          const b64 = await blobToBase64(e.data);
          ws.send(JSON.stringify({ type: "audio", data: b64 }));
        } catch (err) {
          console.warn("[session] send audio failed", err);
        }
      }
    };
    rec.start(6000); // emit chunks every ~6s
  }

  function connectWS() {
    if (!aliveRef.current) return;
    setConnStatus(reconnectAttemptsRef.current === 0 ? "connecting" : "reconnecting");
    const ws = new WebSocket(WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
      console.log("[ws] open");
      reconnectAttemptsRef.current = 0;
      setConnStatus("live");
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      pingTimerRef.current = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "ping" }));
        }
      }, 20000);
    };

    ws.onmessage = (ev) => {
      let msg: ServerMsg;
      try { msg = JSON.parse(typeof ev.data === "string" ? ev.data : ""); }
      catch { return; }
      handleServerMsg(msg);
    };

    ws.onerror = (e) => console.warn("[ws] error", e);
    ws.onclose = () => {
      console.log("[ws] close");
      if (pingTimerRef.current) clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
      if (!aliveRef.current || phase === "fallback-result" || phase === "idle") return;
      reconnectAttemptsRef.current += 1;
      if (reconnectAttemptsRef.current > 3) {
        void runFallback();
        return;
      }
      const delay = Math.min(2000, 500 * 2 ** (reconnectAttemptsRef.current - 1));
      setConnStatus("reconnecting");
      setTimeout(() => connectWS(), delay);
    };
  }

  function handleServerMsg(msg: ServerMsg) {
    console.log("[ws] msg", msg);
    switch (msg.type) {
      case "ready":
        setConnStatus("live");
        break;
      case "state":
        setEmotional({ arousal: msg.arousal, valence: msg.valence, distress: msg.distress });
        break;
      case "transition":
        setTransitioning(true);
        setEmotional((s) => ({ ...s, distress: msg.distress }));
        setTimeout(() => setTransitioning(false), msg.crossfadeMs + 500);
        break;
      case "segment":
        scheduleSegment(msg);
        break;
      case "voice":
        if (msg.status === "cloned") setVoiceCloned(true);
        break;
      case "affirmation":
        playAffirmation(msg);
        break;
      case "transcript":
        setTranscript(msg.text);
        break;
      case "error":
        console.warn("[ws] server error", msg.message);
        break;
    }
  }

  function scheduleSegment(seg: {
    url: string; durationMs: number; crossfadeMs: number; transition: "scheduled" | "mood_shift";
  }) {
    const ctx = audioCtxRef.current;
    if (ctx && ctx.state === "suspended") void ctx.resume();

    const activeKey = activePlayerRef.current;
    const nextKey = activeKey === "A" ? "B" : "A";
    const nextEl = nextKey === "A" ? audioARef.current : audioBRef.current;
    const activeEl = activeKey === "A" ? audioARef.current : audioBRef.current;
    if (!nextEl) return;

    nextEl.src = seg.url;
    nextEl.loop = true;
    nextEl.volume = 0;
    nextEl.play().catch((e) => console.warn("[audio] play failed", e));

    const fadeMs = seg.crossfadeMs;
    const start = performance.now();
    const step = () => {
      const t = Math.min(1, (performance.now() - start) / fadeMs);
      nextEl.volume = t;
      if (activeEl) activeEl.volume = 1 - t;
      if (t < 1) requestAnimationFrame(step);
      else if (activeEl) { try { activeEl.pause(); } catch {} }
    };
    requestAnimationFrame(step);

    activePlayerRef.current = nextKey;
    currentSegmentRef.current = {
      durationMs: seg.durationMs,
      crossfadeMs: seg.crossfadeMs,
      startedAt: performance.now(),
      url: seg.url,
    };
  }

  function playAffirmation(msg: { text: string; audioUrl: string | null; voice: "user" | "default" }) {
    setAffirmation(msg.text);
    if (affirmationTimerRef.current) clearTimeout(affirmationTimerRef.current);
    affirmationTimerRef.current = setTimeout(() => setAffirmation(null), 8000);

    const gain = musicGainRef.current;
    const ctx = audioCtxRef.current;
    if (gain && ctx) {
      const now = ctx.currentTime;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(0.5, now + 0.4); // ~-6dB
    }

    const restore = () => {
      const g = musicGainRef.current;
      const c = audioCtxRef.current;
      if (g && c) {
        const now = c.currentTime;
        g.gain.cancelScheduledValues(now);
        g.gain.setValueAtTime(g.gain.value, now);
        g.gain.linearRampToValueAtTime(1, now + 0.6);
      }
    };

    if (msg.audioUrl) {
      const a = new Audio(msg.audioUrl);
      affirmationAudioRef.current = a;
      a.onended = restore;
      a.onerror = restore;
      a.play().catch(() => restore());
    } else {
      if ("speechSynthesis" in window) {
        const u = new SpeechSynthesisUtterance(msg.text);
        u.rate = 0.95; u.pitch = 1;
        u.onend = restore;
        u.onerror = () => restore();
        window.speechSynthesis.speak(u);
      } else {
        setTimeout(restore, 3000);
      }
    }
  }

  async function runFallback() {
    setConnStatus("offline");
    setPhase("fallback-loading");
    try {
      // Force a fresh chunk
      try { recorderRef.current?.requestData(); } catch {}
      await new Promise((r) => setTimeout(r, 300));
      const blob = lastChunkRef.current;
      if (!blob) throw new Error("no audio");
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
      if (!res.ok) throw new Error(`status ${res.status}`);
      const data = (await res.json()) as SessionResult;
      setFallback(data);
      setPhase("fallback-result");
    } catch (err) {
      console.error("[fallback] failed", err);
      setPhase("error");
    }
  }

  function endSession() {
    try {
      wsRef.current?.send(JSON.stringify({ type: "bye" }));
    } catch {}
    aliveRef.current = false;
    teardown();
    aliveRef.current = true;
    setPhase("idle");
    setAffirmation(null);
    setTranscript(null);
    setVoiceCloned(false);
    setEmotional({ arousal: 0.4, valence: 0.5, distress: 0.3 });
    reconnectAttemptsRef.current = 0;
  }

  const mood = moodFromDistress(state.distress);
  const bgStyle = { background: mood.gradient };

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-8 bg-neutral-950 transition-[background] duration-[2000ms]">
      {/* Hidden audio elements for music crossfade */}
      <audio ref={audioARef} hidden />
      <audio ref={audioBRef} hidden />

      <PhoneFrame bgStyle={bgStyle}>
        {phase === "idle" && <IdleView onStart={startSession} />}
        {phase === "live" && (
          <LiveView
            state={state}
            mood={mood}
            affirmation={affirmation}
            transcript={transcript}
            voiceCloned={voiceCloned}
            transitioning={transitioning}
            connStatus={connStatus}
            onEnd={endSession}
          />
        )}
        {phase === "fallback-loading" && <LoadingView />}
        {phase === "fallback-result" && fallback && (
          <ResultView result={fallback} mood={moodFromDistress(fallback.state.distress)} onReset={endSession} />
        )}
        {phase === "error" && <ErrorView onRetry={startSession} onReset={endSession} />}
      </PhoneFrame>
    </main>
  );
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => {
      const s = r.result as string;
      const i = s.indexOf(",");
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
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
          <span className="tabular-nums">{time || "\u00A0"}</span>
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
        A moment, just for you
      </h1>
      <p className="mt-1 text-xs text-muted-foreground">
        Breathe with us while we listen
      </p>

      <div className="mt-8 flex flex-col items-center gap-3">
        <div className="relative h-28 w-28">
          <span className="absolute inset-0 rounded-full bg-primary/20 animate-ping" />
          <span className="absolute inset-2 rounded-full bg-primary/30 animate-ping [animation-delay:300ms]" />
          <div className="relative h-full w-full rounded-full bg-primary/90 flex items-center justify-center text-primary-foreground text-2xl">
            ☎
          </div>
        </div>
        <p className="text-xs text-muted-foreground">Ready when you are</p>
      </div>

      <div className="mt-auto w-full space-y-4">
        <div className="rounded-2xl bg-card/60 backdrop-blur-md border border-white/40 p-4 text-left">
          <p className="text-[10px] uppercase tracking-[0.25em] text-muted-foreground">
            How it works
          </p>
          <p className="mt-1 text-sm text-foreground/90 leading-snug">
            Speak freely. Music shifts with how you sound, and gentle
            affirmations return in your own voice.
          </p>
        </div>
        <button
          onClick={onStart}
          className="w-full rounded-full bg-primary py-4 text-primary-foreground text-sm font-medium shadow-[0_10px_40px_-10px_oklch(0.62_0.11_250)] hover:scale-[1.02] transition-transform"
        >
          🎙  Begin live session
        </button>
      </div>
    </div>
  );
}

function LiveView({
  state, mood, affirmation, transcript, voiceCloned, transitioning, connStatus, onEnd,
}: {
  state: EmotionalState;
  mood: { word: string; gradient: string };
  affirmation: string | null;
  transcript: string | null;
  voiceCloned: boolean;
  transitioning: boolean;
  connStatus: "connecting" | "live" | "reconnecting" | "offline";
  onEnd: () => void;
}) {
  // Breathing-ball scale & color from state.
  // Calmer (low distress) => larger, slower, cooler. Higher distress => tighter, warmer.
  const calm = 1 - state.distress;
  const size = 140 + calm * 80; // 140..220
  const breathDuration = 3 + calm * 4; // 3..7s
  // Hue: 200 (cool) -> 20 (warm) as distress rises
  const hue = Math.round(200 - state.distress * 180);
  const intensity = transitioning ? 0.9 : 0.7;
  return (
    <div className="flex h-full flex-col items-center text-center">
      <div className="flex items-center gap-2">
        <span className={`h-1.5 w-1.5 rounded-full ${connStatus === "live" ? "bg-emerald-500" : connStatus === "reconnecting" ? "bg-amber-500 animate-pulse" : "bg-muted-foreground"}`} />
        <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
          {connStatus === "live" ? "Listening · live" : connStatus === "reconnecting" ? "Reconnecting…" : connStatus === "connecting" ? "Connecting…" : "Offline"}
        </p>
      </div>
      <p className="mt-1 text-xs text-muted-foreground capitalize">{mood.word}</p>

      <div className="flex-1 flex items-center justify-center w-full relative">
        <div
          className="rounded-full transition-all ease-in-out"
          style={{
            width: `${size}px`,
            height: `${size}px`,
            background: `radial-gradient(circle at 35% 30%, hsla(${hue}, 80%, 80%, ${intensity}), hsla(${hue + 20}, 70%, 55%, ${intensity * 0.7}) 70%)`,
            boxShadow: `0 0 ${transitioning ? 120 : 80}px hsla(${hue}, 80%, 60%, 0.5)`,
            animation: `breathe ${breathDuration}s ease-in-out infinite`,
            transition: "width 1.5s ease, height 1.5s ease, background 1.5s ease, box-shadow 1.5s ease",
          }}
        />
        <style>{`@keyframes breathe { 0%,100% { transform: scale(1); } 50% { transform: scale(1.08); } }`}</style>
      </div>

      {affirmation && (
        <div className="px-2 pb-4 animate-in fade-in duration-700">
          <p className="text-base font-light text-foreground leading-snug">
            {affirmation}
          </p>
          {voiceCloned && (
            <p className="mt-1 text-[10px] uppercase tracking-[0.25em] text-muted-foreground/70">
              in your voice
            </p>
          )}
        </div>
      )}

      {transcript && !affirmation && (
        <p className="text-[10px] text-muted-foreground/60 italic line-clamp-2 px-4 pb-3">
          {transcript}
        </p>
      )}

      <button
        onClick={onEnd}
        className="mt-2 mb-1 h-14 w-14 rounded-full bg-destructive flex items-center justify-center shadow-[0_10px_30px_-5px_rgba(220,40,40,0.5)] hover:scale-105 transition-transform"
        aria-label="End session"
      >
        <span className="h-5 w-5 rounded-sm bg-white" />
      </button>
      <p className="text-[10px] text-muted-foreground">End session</p>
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
