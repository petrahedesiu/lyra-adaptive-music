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
      className="flex min-h-screen items-center justify-center px-6 py-16 transition-[background] duration-[2000ms] ease-in-out"
      style={bgStyle}
    >
      <div className="w-full max-w-2xl">
        {phase === "idle" && <IdleView onStart={startRecording} />}
        {phase === "recording" && (
          <RecordingView elapsed={elapsed} onStop={stopRecording} />
        )}
        {phase === "loading" && <LoadingView />}
        {phase === "result" && result && mood && (
          <ResultView result={result} mood={mood} onReset={reset} />
        )}
        {phase === "error" && <ErrorView onRetry={retry} onReset={reset} />}
      </div>
    </main>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-3xl bg-card/70 backdrop-blur-xl p-10 md:p-14 shadow-[0_10px_60px_-20px_rgba(80,80,140,0.25)] border border-white/40 transition-all duration-700">
      {children}
    </div>
  );
}

function IdleView({ onStart }: { onStart: () => void }) {
  return (
    <Card>
      <div className="flex flex-col items-center text-center gap-8">
        <h1 className="text-3xl md:text-4xl font-light tracking-tight text-foreground">
          How are you, really?
        </h1>
        <p className="text-muted-foreground max-w-md leading-relaxed">
          Take a breath. Speak freely for a moment — about your day, how your body feels,
          anything at all. We'll listen and send something gentle back.
        </p>
        <button
          onClick={onStart}
          className="group relative h-32 w-32 rounded-full bg-primary text-primary-foreground shadow-[0_0_60px_-10px_oklch(0.62_0.11_250)] hover:shadow-[0_0_80px_-5px_oklch(0.62_0.11_250)] transition-all duration-700 hover:scale-105"
          aria-label="Start recording"
        >
          <span className="absolute inset-0 rounded-full bg-primary/30 animate-ping" />
          <span className="relative text-sm font-medium tracking-wide">Begin</span>
        </button>
        <p className="text-xs text-muted-foreground/80">Tap to start recording</p>
      </div>
    </Card>
  );
}

function RecordingView({ elapsed, onStop }: { elapsed: number; onStop: () => void }) {
  const mm = String(Math.floor(elapsed / 60)).padStart(2, "0");
  const ss = String(elapsed % 60).padStart(2, "0");
  return (
    <Card>
      <div className="flex flex-col items-center text-center gap-8">
        <div className="relative">
          <span className="absolute inset-0 rounded-full bg-destructive/20 animate-ping" />
          <div className="relative h-24 w-24 rounded-full bg-destructive/80 flex items-center justify-center">
            <span className="h-6 w-6 rounded-sm bg-white/90" />
          </div>
        </div>
        <div className="space-y-2">
          <p className="text-lg text-foreground">I'm listening</p>
          <p className="text-3xl font-light tabular-nums text-muted-foreground">
            {mm}:{ss}
          </p>
        </div>
        <button
          onClick={onStop}
          className="px-8 py-3 rounded-full bg-foreground/90 text-background text-sm font-medium hover:bg-foreground transition-all"
        >
          I'm done
        </button>
      </div>
    </Card>
  );
}

function LoadingView() {
  return (
    <Card>
      <div className="flex flex-col items-center text-center gap-6 py-8">
        <div className="flex gap-2">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="h-3 w-3 rounded-full bg-primary/60 animate-pulse"
              style={{ animationDelay: `${i * 200}ms`, animationDuration: "1.4s" }}
            />
          ))}
        </div>
        <p className="text-lg text-muted-foreground font-light">Listening to you…</p>
      </div>
    </Card>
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
    <div className="space-y-8 animate-in fade-in duration-1000">
      <Card>
        <div className="flex flex-col items-center text-center gap-10">
          <p className="text-xs uppercase tracking-[0.3em] text-muted-foreground">
            You sound {mood.word}
          </p>
          <div className="space-y-6 max-w-xl">
            {result.affirmations.map((line, i) => (
              <p
                key={i}
                className="text-2xl md:text-3xl font-light leading-relaxed text-foreground"
              >
                {line}
              </p>
            ))}
          </div>

          <div className="w-full max-w-md flex flex-col items-center gap-4 pt-4">
            <button
              onClick={togglePlay}
              className="px-8 py-4 rounded-full bg-primary text-primary-foreground text-sm font-medium tracking-wide hover:scale-105 transition-all duration-500 shadow-[0_10px_40px_-10px_oklch(0.62_0.11_250)]"
            >
              {playing ? "Pause your track" : "Play your track"}
            </button>
            <audio
              ref={audioRef}
              src={result.musicUrl}
              controls
              className="w-full opacity-70"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
            />
          </div>
        </div>
      </Card>

      <Card>
        <div className="space-y-3">
          <p className="text-xs uppercase tracking-[0.3em] text-muted-foreground">
            What I heard
          </p>
          <p className="text-base leading-relaxed text-foreground/80 italic">
            "{result.transcript}"
          </p>
        </div>
      </Card>

      <div className="flex justify-center">
        <button
          onClick={onReset}
          className="px-8 py-3 rounded-full bg-foreground/90 text-background text-sm font-medium hover:bg-foreground transition-all"
        >
          New check-in
        </button>
      </div>
    </div>
  );
}

function ErrorView({ onRetry, onReset }: { onRetry: () => void; onReset: () => void }) {
  return (
    <Card>
      <div className="flex flex-col items-center text-center gap-6">
        <p className="text-xl font-light text-foreground">
          Something went wrong, let's try that again.
        </p>
        <div className="flex gap-3">
          <button
            onClick={onRetry}
            className="px-6 py-3 rounded-full bg-primary text-primary-foreground text-sm font-medium hover:scale-105 transition-all"
          >
            Try again
          </button>
          <button
            onClick={onReset}
            className="px-6 py-3 rounded-full border border-border text-foreground text-sm font-medium hover:bg-muted transition-all"
          >
            Start over
          </button>
        </div>
      </div>
    </Card>
  );
}
