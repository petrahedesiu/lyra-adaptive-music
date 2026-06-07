import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Voice Check-in — a moment to breathe" },
      { name: "description", content: "Record a short voice check-in and receive a calming, personalized response." },
      { property: "og:title", content: "Voice Check-in" },
      { property: "og:description", content: "A gentle wellness companion for your day." },
    ],
  }),
  component: Index,
});

const SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImZ4bHlzZ2FjaXp3bWVjZ2JoanpzIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA4MzM5MTgsImV4cCI6MjA5NjQwOTkxOH0.EFzw1i63ITG07LESKe_C1_0s5Uq4bPWMRH76az91cGs";
const ENDPOINT = "https://fxlysgacizwmecgbhjzs.supabase.co/functions/v1/session";
// Set to true while iterating on UI; flip to false for live pipeline.
const USE_MOCK = false;

type SessionResult = {
  transcript: string;
  state: { arousal: number; valence: number; distress: number };
  bpm: number;
  musicUrl: string;
  affirmations: string[];
};

type Phase = "idle" | "recording" | "loading" | "result" | "error";

function moodFromDistress(d: number): { word: string; gradient: string } {
  if (d >= 0.66) return { word: "tense", gradient: "var(--tense-gradient)" };
  if (d >= 0.33) return { word: "stirring", gradient: "var(--calm-gradient)" };
  return { word: "settled", gradient: "var(--settled-gradient)" };
}

function Index() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [result, setResult] = useState<SessionResult | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastBlobRef = useRef<Blob | null>(null);

  useEffect(() => {
    return () => {
      streamRef.current?.getTracks().forEach((t) => t.stop());
      if (timerRef.current) window.clearInterval(timerRef.current);
    };
  }, []);

  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      chunksRef.current = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      rec.onstop = async () => {
        const blob = new Blob(chunksRef.current, { type: mime || "audio/webm" });
        streamRef.current?.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        await uploadAudio(blob);
      };
      rec.start();
      mediaRecorderRef.current = rec;
      setPhase("recording");
      setElapsed(0);
      timerRef.current = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    } catch (err) {
      console.error(err);
      setPhase("error");
    }
  }

  function stopRecording() {
    if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    mediaRecorderRef.current?.stop();
  }

  async function uploadAudio(blob: Blob) {
    lastBlobRef.current = blob;
    setPhase("loading");
    try {
      const form = new FormData();
      const ext = blob.type.includes("wav") ? "wav" : "webm";
      form.append("file", blob, `checkin.${ext}`);
      const url = USE_MOCK ? `${ENDPOINT}?mock=1` : ENDPOINT;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
          apikey: SUPABASE_ANON_KEY,
        },
        body: form,
      });
      if (!res.ok) throw new Error(`Request failed: ${res.status}`);
      const data = (await res.json()) as SessionResult;
      setResult(data);
      setPhase("result");
    } catch (err) {
      console.error(err);
      setPhase("error");
    }
  }

  function reset() {
    setResult(null);
    setElapsed(0);
    lastBlobRef.current = null;
    setPhase("idle");
  }

  function retry() {
    if (lastBlobRef.current) {
      void uploadAudio(lastBlobRef.current);
    } else {
      reset();
    }
  }

  const mood = result ? moodFromDistress(result.state.distress) : null;
  const bgStyle =
    phase === "result" && mood
      ? { background: mood.gradient }
      : { background: "var(--calm-gradient)" };

  return (
    <main
      className="flex min-h-screen items-center justify-center px-4 py-8 bg-neutral-950 transition-[background] duration-[2000ms]"
    >
      <PhoneFrame bgStyle={bgStyle}>
        {phase === "idle" && <IdleView onStart={startRecording} />}
        {phase === "recording" && (
          <RecordingView elapsed={elapsed} onStop={stopRecording} />
        )}
        {phase === "loading" && <LoadingView />}
        {phase === "result" && result && mood && (
          <ResultView result={result} mood={mood} onReset={reset} />
        )}
        {phase === "error" && <ErrorView onRetry={retry} onReset={reset} />}
      </PhoneFrame>
    </main>
  );
}

function PhoneFrame({
  children,
  bgStyle,
}: {
  children: React.ReactNode;
  bgStyle: React.CSSProperties;
}) {
  const [time, setTime] = useState(() => formatClock(new Date()));
  useEffect(() => {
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
          <span className="tabular-nums">{time}</span>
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
        A counselor will be with you shortly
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
            Share how you're feeling. We'll listen and send something calming
            back to keep you company on the line.
          </p>
        </div>
        <button
          onClick={onStart}
          className="w-full rounded-full bg-primary py-4 text-primary-foreground text-sm font-medium shadow-[0_10px_40px_-10px_oklch(0.62_0.11_250)] hover:scale-[1.02] transition-transform"
        >
          🎙  Tap to speak
        </button>
      </div>
    </div>
  );
}

function RecordingView({ elapsed, onStop }: { elapsed: number; onStop: () => void }) {
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  return (
    <div className="flex h-full flex-col items-center text-center">
      <p className="text-[11px] uppercase tracking-[0.3em] text-foreground/60">
        Recording
      </p>
      <h2 className="mt-2 text-xl font-light text-foreground">I'm listening</h2>
      <p className="mt-1 text-3xl font-light tabular-nums text-muted-foreground">
        {mm}:{ss}
      </p>

      <div className="mt-10 flex h-32 items-end justify-center gap-1.5">
        {Array.from({ length: 24 }).map((_, i) => (
          <span
            key={i}
            className="w-1.5 rounded-full bg-destructive/70 animate-pulse"
            style={{
              height: `${20 + Math.abs(Math.sin(i * 0.7)) * 80}px`,
              animationDelay: `${i * 60}ms`,
              animationDuration: "1s",
            }}
          />
        ))}
      </div>

      <button
        onClick={onStop}
        className="mt-auto h-16 w-16 rounded-full bg-destructive flex items-center justify-center shadow-[0_10px_30px_-5px_rgba(220,40,40,0.5)] hover:scale-105 transition-transform"
        aria-label="End recording"
      >
        <span className="h-5 w-5 rounded-sm bg-white" />
      </button>
      <p className="mt-2 text-xs text-muted-foreground">Tap to end</p>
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
