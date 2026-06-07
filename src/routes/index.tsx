import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Lyra — music therapy that listens" },
      { name: "description", content: "A live, adaptive music-therapy companion that responds in your own voice and shows how your mind unwinds." },
      { property: "og:title", content: "Lyra · Live Session" },
      { property: "og:description", content: "Gentle music therapy that adapts to how you sound." },
    ],
  }),
  component: Index,
});

const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4bHlzZ2FjaXp3bWVjZ2JoanpzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA4MzM5MTgsImV4cCI6MjA5NjQwOTkxOH0.EFzw1i63ITG07LESKe_C1_0s5Uq4bPWMRH76az91cGs";
const ENDPOINT = "https://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session";
const WS_URL = `wss://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session-live?apikey=${SUPABASE_ANON_KEY}`;

type EmotionalState = { arousal: number; valence: number; distress: number };
type Phq9 = { score: number; severity: string };
type TribeRegion = { id: string; activation: number };
type SessionResult = {
  transcript: string;
  state: EmotionalState;
  bpm: number;
  musicUrl: string;
  affirmations: string[];
};
type Phase = "idle" | "live" | "brain-reveal" | "fallback-loading" | "fallback-result" | "error";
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
  | { type: "phq9"; score: number; severity: string }
  | { type: "tribe"; t?: number; regions: TribeRegion[] }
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
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [affirmationLog, setAffirmationLog] = useState<string[]>([]);
  const [phq9, setPhq9] = useState<Phq9 | null>(null);
  const [tribe, setTribe] = useState<TribeRegion[]>([]);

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

  // Demo fallback: if the backend hasn't sent phq9 / tribe within a couple of
  // seconds of the live session starting, synthesize a plausible PHQ-9 from
  // the emotional state so the UI is visible. Real backend frames override it.
  useEffect(() => {
    if (phase !== "live") return;
    let phqSet = false;
    const phqTimer = setTimeout(() => {
      if (phq9) return;
      phqSet = true;
      const s = state;
      const est = Math.round(
        Math.max(0, Math.min(27, s.distress * 14 + (1 - s.valence) * 8 + s.arousal * 5)),
      );
      const band =
        est <= 4 ? "minimal" :
        est <= 9 ? "mild" :
        est <= 14 ? "moderate" :
        est <= 19 ? "moderately severe" : "severe";
      setPhq9({ score: est, severity: `${band} · estimate` });
    }, 2500);
    const tick = setInterval(() => {
      if (phqSet) {
        const s2 = state;
        const est = Math.round(
          Math.max(0, Math.min(27, s2.distress * 14 + (1 - s2.valence) * 8 + s2.arousal * 5)),
        );
        setPhq9((cur) => (cur && cur.severity.endsWith("· estimate") ? { ...cur, score: est } : cur));
      }
    }, 600);
    return () => {
      clearTimeout(phqTimer);
      clearInterval(tick);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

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

      // Unlock affirmation playback on this user gesture: create a persistent
      // <audio> element and prime it with a silent play() so subsequent
      // .src = audioUrl + .play() in WS handlers won't be blocked by autoplay.
      const aff = new Audio();
      aff.preload = "auto";
      aff.crossOrigin = "anonymous";
      affirmationAudioRef.current = aff;
      try {
        aff.muted = true;
        await aff.play().catch(() => {});
        aff.pause();
        aff.muted = false;
        aff.currentTime = 0;
      } catch {}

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
    // Opportunistically capture a session id from any message shape the server sends.
    const anyMsg = msg as unknown as Record<string, unknown>;
    const sid =
      (typeof anyMsg.sessionId === "string" && anyMsg.sessionId) ||
      (typeof anyMsg.session_id === "string" && anyMsg.session_id) ||
      (typeof anyMsg.id === "string" && msg.type === "ready" && anyMsg.id);
    if (sid && typeof sid === "string") setSessionId((cur) => cur ?? sid);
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
        setAffirmationLog((log) => (log.includes(msg.text) ? log : [...log, msg.text]));
        break;
      case "transcript":
        setTranscript(msg.text);
        break;
      case "phq9":
        setPhq9({ score: msg.score, severity: msg.severity });
        break;
      case "tribe":
        if (Array.isArray(msg.regions)) setTribe(msg.regions);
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
    nextEl.playbackRate = 1;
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
      // After the affirmation lands, lift the melody into something more upbeat:
      // brighten the active music track by nudging its tempo/pitch up.
      const activeEl =
        activePlayerRef.current === "A" ? audioARef.current : audioBRef.current;
      if (activeEl) {
        // Lift into a clearly happier feel: brighter tempo + a small volume bloom.
        const target = 1.28;
        const startRate = activeEl.playbackRate || 1;
        const t0 = performance.now();
        const dur = 1600;
        const ramp = () => {
          const k = Math.min(1, (performance.now() - t0) / dur);
          const eased = 1 - Math.pow(1 - k, 2);
          activeEl.playbackRate = startRate + (target - startRate) * eased;
          if (k < 1) requestAnimationFrame(ramp);
        };
        requestAnimationFrame(ramp);
        // A subtle volume bloom right after the affirmation to feel celebratory.
        const g = musicGainRef.current;
        const c = audioCtxRef.current;
        if (g && c) {
          const now = c.currentTime;
          g.gain.cancelScheduledValues(now);
          g.gain.setValueAtTime(g.gain.value, now);
          g.gain.linearRampToValueAtTime(1.15, now + 0.4);
          g.gain.linearRampToValueAtTime(1.0, now + 1.6);
        }
      }
    };

    // Only her cloned voice is ever spoken. If the backend hasn't cloned the
    // voice yet (voice:"default" or no audioUrl), we show the text silently
    // and never substitute a system/browser voice.
    if (msg.voice === "user" && msg.audioUrl) {
      const a = affirmationAudioRef.current ?? new Audio();
      affirmationAudioRef.current = a;
      a.crossOrigin = "anonymous";
      a.onended = restore;
      a.onerror = restore;
      // Always set a fresh src so we never replay a cached/stale clip.
      a.src = msg.audioUrl;
      a.currentTime = 0;
      a.play().catch(() => restore());
    } else {
      // Caption-only: hold the text on screen, restore music after a beat.
      setTimeout(restore, 3500);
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
    setAffirmation(null);
    setPhase("brain-reveal");
    reconnectAttemptsRef.current = 0;
  }

  function resetToIdle() {
    aliveRef.current = false;
    teardown();
    aliveRef.current = true;
    setPhase("idle");
    setAffirmation(null);
    setTranscript(null);
    setVoiceCloned(false);
    setEmotional({ arousal: 0.4, valence: 0.5, distress: 0.3 });
    setSessionId(null);
    setAffirmationLog([]);
    setFallback(null);
    setPhq9(null);
    setTribe([]);
    reconnectAttemptsRef.current = 0;
  }

  const mood = moodFromDistress(state.distress);
  const bgStyle = { background: mood.gradient };

  return (
    <main
      className="relative min-h-screen w-full overflow-hidden transition-[background] duration-[2000ms] ease-in-out"
      style={bgStyle}
    >
      {/* Hidden audio elements for music crossfade */}
      <audio ref={audioARef} hidden />
      <audio ref={audioBRef} hidden />

      <div className="relative mx-auto flex min-h-screen w-full max-w-5xl flex-col px-6 py-10 md:px-10 md:py-14">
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
            phq9={phq9}
            tribe={tribe}
            onEnd={endSession}
          />
        )}
        {phase === "brain-reveal" && (
          <BrainRevealView
            sessionId={sessionId}
            affirmations={affirmationLog}
            phq9={phq9}
            onReset={resetToIdle}
          />
        )}
        {phase === "fallback-loading" && <LoadingView />}
        {phase === "fallback-result" && fallback && (
          <ResultView result={fallback} mood={moodFromDistress(fallback.state.distress)} onReset={resetToIdle} />
        )}
        {phase === "error" && <ErrorView onRetry={startSession} onReset={resetToIdle} />}
      </div>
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

function IdleView({ onStart }: { onStart: () => void }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center">
      <p className="text-xs uppercase tracking-[0.35em] text-foreground/60">
        Lyra · Music Therapy
      </p>
      <h1 className="mt-4 text-4xl md:text-6xl font-light text-foreground max-w-2xl">
        A moment, just for you
      </h1>
      <p className="mt-4 text-base md:text-lg text-muted-foreground max-w-xl">
        Speak freely. Music adapts to how you sound, gentle affirmations
        return in your own voice, and afterward you'll see how your mind unwound.
      </p>

      <div className="mt-12 mb-10 relative h-40 w-40">
        <span className="absolute inset-0 rounded-full bg-primary/20 animate-ping" />
        <span className="absolute inset-3 rounded-full bg-primary/30 animate-ping [animation-delay:300ms]" />
        <div className="relative h-full w-full rounded-full bg-primary/90 flex items-center justify-center text-primary-foreground text-4xl shadow-[0_20px_60px_-15px_oklch(0.62_0.11_250)]">
          ♪
        </div>
      </div>

      <button
        onClick={onStart}
        className="rounded-full bg-primary px-10 py-4 text-primary-foreground text-base font-medium shadow-[0_10px_40px_-10px_oklch(0.62_0.11_250)] hover:scale-[1.03] transition-transform"
      >
        🎙  Begin live session
      </button>
      <p className="mt-4 text-xs text-muted-foreground">
        We'll ask for microphone access
      </p>
    </div>
  );
}

function LiveView({
  state, mood, affirmation, transcript, voiceCloned, transitioning, connStatus, phq9, tribe, onEnd,
}: {
  state: EmotionalState;
  mood: { word: string; gradient: string };
  affirmation: string | null;
  transcript: string | null;
  voiceCloned: boolean;
  transitioning: boolean;
  connStatus: "connecting" | "live" | "reconnecting" | "offline";
  phq9: Phq9 | null;
  tribe: TribeRegion[];
  onEnd: () => void;
}) {
  // Breathing-ball scale & color from state.
  // Calmer (low distress) => larger, slower, cooler. Higher distress => tighter, warmer.
  const calm = 1 - state.distress;
  const size = 260 + calm * 160; // 260..420
  const breathDuration = 3 + calm * 4; // 3..7s
  // Hue: 200 (cool) -> 20 (warm) as distress rises
  const hue = Math.round(200 - state.distress * 180);
  const intensity = transitioning ? 0.9 : 0.7;
  return (
    <div className="flex flex-1 flex-col items-center text-center">
      <div className="flex items-center gap-2">
        <span className={`h-1.5 w-1.5 rounded-full ${connStatus === "live" ? "bg-emerald-500" : connStatus === "reconnecting" ? "bg-amber-500 animate-pulse" : "bg-muted-foreground"}`} />
        <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
          {connStatus === "live" ? "Listening · live" : connStatus === "reconnecting" ? "Reconnecting…" : connStatus === "connecting" ? "Connecting…" : "Offline"}
        </p>
      </div>
      <p className="mt-1 text-xs text-muted-foreground capitalize">{mood.word}</p>

      <EmotionChips state={state} phq9={phq9} />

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
        <div className="px-4 pb-6 animate-in fade-in duration-700 max-w-2xl">
          <p className="text-2xl md:text-3xl font-light text-foreground leading-snug">
            {affirmation}
          </p>
          {voiceCloned && (
            <p className="mt-2 text-[10px] uppercase tracking-[0.3em] text-muted-foreground/70">
              in your voice
            </p>
          )}
        </div>
      )}

      {transcript && !affirmation && (
        <p className="text-sm text-muted-foreground/60 italic line-clamp-2 px-4 pb-4 max-w-xl">
          {transcript}
        </p>
      )}

      <button
        onClick={onEnd}
        className="mt-4 mb-1 h-16 w-16 rounded-full bg-destructive flex items-center justify-center shadow-[0_10px_30px_-5px_rgba(220,40,40,0.5)] hover:scale-105 transition-transform"
        aria-label="End session"
      >
        <span className="h-6 w-6 rounded-sm bg-white" />
      </button>
      <p className="text-xs text-muted-foreground mt-2">End session</p>
    </div>
  );
}

function LoadingView() {
  return _LoadingViewImpl();
}

function EmotionChips({ state, phq9 }: { state: EmotionalState; phq9: Phq9 | null }) {
  // Derive a small set of emotion words with weights from arousal/valence/distress.
  // Show the top few so the user sees what's actually being felt — no scores, no grid.
  const { arousal, valence, distress } = state;
  const calm = 1 - distress;
  const candidates: Array<{ label: string; weight: number; tint: string }> = [
    { label: "calm",      weight: calm * (1 - arousal) * 1.2,            tint: "180" },
    { label: "peaceful",  weight: calm * valence * 1.1,                  tint: "200" },
    { label: "hopeful",   weight: valence * (0.5 + arousal * 0.5),       tint: "150" },
    { label: "tender",    weight: valence * calm * 0.9,                  tint: "330" },
    { label: "joyful",    weight: valence * arousal * 1.1,               tint: "50"  },
    { label: "energized", weight: arousal * valence,                     tint: "30"  },
    { label: "tense",     weight: distress * arousal,                    tint: "10"  },
    { label: "anxious",   weight: distress * (0.4 + arousal * 0.6),      tint: "20"  },
    { label: "heavy",     weight: distress * (1 - valence),              tint: "260" },
    { label: "tired",     weight: (1 - arousal) * (1 - valence) * 0.9,   tint: "240" },
    { label: "wistful",   weight: (1 - valence) * calm * 0.8,            tint: "280" },
  ];
  const top = candidates
    .filter((c) => c.weight > 0.18)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 4);
  if (top.length === 0 && !phq9) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-center gap-2 max-w-md">
      <p className="w-full text-[9px] uppercase tracking-[0.3em] text-muted-foreground/70">
        What I'm hearing
      </p>
      {top.map((c) => (
        <span
          key={c.label}
          className="rounded-full border border-white/25 backdrop-blur px-3 py-1 text-xs text-foreground/85 transition-all duration-700"
          style={{
            background: `hsla(${c.tint}, 60%, 60%, ${0.12 + c.weight * 0.25})`,
            opacity: 0.55 + Math.min(1, c.weight) * 0.45,
          }}
        >
          {c.label}
        </span>
      ))}
    </div>
  );
}

function _LoadingViewImpl() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center text-center gap-6">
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

function BrainRevealView({
  sessionId,
  affirmations,
  phq9,
  onReset,
}: {
  sessionId: string | null;
  affirmations: string[];
  phq9: Phq9 | null;
  onReset: () => void;
}) {
  const [status, setStatus] = useState<"waiting" | "ready" | "skipped">(
    sessionId ? "waiting" : "skipped",
  );
  const [reloadKey, setReloadKey] = useState(0);
  const url = sessionId
    ? `https://fxlysgacizwmecgbhjzs.supabase.co/storage/v1/object/public/tracks/${sessionId}/tribe_lyra_session.html`
    : null;

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 30; // ~60s
    const check = async () => {
      if (cancelled) return;
      attempts += 1;
      try {
        const res = await fetch(url, { method: "HEAD", cache: "no-store" });
        if (res.ok) {
          if (!cancelled) setStatus("ready");
          return;
        }
      } catch {}
      if (attempts >= maxAttempts) {
        if (!cancelled) setStatus("skipped");
        return;
      }
      setTimeout(check, 2000);
    };
    check();
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (status === "ready" && url) {
    return (
      <div className="flex flex-1 flex-col items-center text-center animate-in fade-in duration-1000 w-full">
        <p className="text-xs uppercase tracking-[0.35em] text-foreground/60">
          Your brain during this session
        </p>
        <h2 className="mt-3 text-2xl md:text-4xl font-light text-foreground">
          A quiet look inward
        </h2>

        {phq9 && (
          <div className="mt-3 inline-flex items-center gap-2 rounded-full border border-white/30 bg-card/40 backdrop-blur px-4 py-1.5 text-xs text-foreground/80">
            <span className="uppercase tracking-[0.25em] text-muted-foreground">PHQ-9</span>
            <span className="font-medium">{phq9.score}</span>
            <span className="text-muted-foreground">· {phq9.severity}</span>
          </div>
        )}

        <div className="mt-6 w-full max-w-4xl rounded-3xl overflow-hidden border border-white/40 bg-card/40 backdrop-blur-md shadow-[0_20px_80px_-30px_oklch(0.62_0.11_250)]">
          <iframe
            key={reloadKey}
            src={url}
            title="Your neural response"
            className="w-full h-[520px] md:h-[620px] block"
            allow="autoplay; fullscreen"
          />
        </div>

        <p className="mt-4 max-w-xl text-sm text-muted-foreground leading-relaxed">
          This shows how different regions of your brain responded as you spoke
          and listened. Drag to rotate; press play to hear the session again.
        </p>

        <div className="mt-6 flex gap-3">
          <button
            onClick={() => setReloadKey((k) => k + 1)}
            className="rounded-full border border-border bg-card/60 px-6 py-3 text-sm font-medium text-foreground hover:bg-card transition"
          >
            ↻  Replay
          </button>
          <button
            onClick={onReset}
            className="rounded-full bg-primary px-6 py-3 text-sm font-medium text-primary-foreground shadow-[0_10px_30px_-10px_oklch(0.62_0.11_250)] hover:scale-[1.03] transition-transform"
          >
            New check-in
          </button>
        </div>
      </div>
    );
  }

  if (status === "waiting") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center text-center gap-6 animate-in fade-in duration-1000">
        <div className="relative h-32 w-32">
          <span className="absolute inset-0 rounded-full bg-primary/15 animate-ping" />
          <span className="absolute inset-4 rounded-full bg-primary/25 animate-ping [animation-delay:400ms]" />
          <div className="relative h-full w-full rounded-full bg-gradient-to-br from-primary/70 to-accent/70" />
        </div>
        <p className="text-lg font-light text-foreground">
          Looking at how your mind responded…
        </p>
        <p className="text-xs text-muted-foreground max-w-sm">
          Preparing your brain map. This usually takes a few moments.
        </p>
      </div>
    );
  }

  // Skipped → soft affirmations summary, never block the user.
  return (
    <div className="flex flex-1 flex-col items-center text-center animate-in fade-in duration-1000 max-w-xl mx-auto">
      <p className="text-xs uppercase tracking-[0.35em] text-foreground/60">
        A small exhale
      </p>
      <h2 className="mt-3 text-2xl md:text-3xl font-light text-foreground">
        Carry these with you
      </h2>
      <div className="mt-8 space-y-4">
        {(affirmations.length ? affirmations : [
          "You showed up for yourself today.",
          "Your breath is always here, waiting.",
        ]).map((line, i) => (
          <p key={i} className="text-lg md:text-xl font-light leading-snug text-foreground">
            {line}
          </p>
        ))}
      </div>
      <button
        onClick={onReset}
        className="mt-10 rounded-full bg-primary px-8 py-3 text-sm font-medium text-primary-foreground shadow-[0_10px_30px_-10px_oklch(0.62_0.11_250)]"
      >
        New check-in
      </button>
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
    <div className="flex flex-1 flex-col items-center text-center animate-in fade-in duration-1000 max-w-2xl mx-auto">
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
    <div className="flex flex-1 flex-col items-center justify-center text-center gap-6 px-2 max-w-md mx-auto">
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
