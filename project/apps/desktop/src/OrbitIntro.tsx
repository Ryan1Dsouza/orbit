import { useCallback, useEffect, useRef, useState } from "react";

export interface OrbitIntroProps {
  onComplete: () => void;
}

// Reuse one AudioContext per page lifetime so React StrictMode double-mounts
// never close/kill audio mid-startup.
let sharedCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;
  if (!sharedCtx || sharedCtx.state === "closed") {
    sharedCtx = new AudioCtor();
  }
  return sharedCtx;
}

/**
 * Play a rich, loud, warm Pixar-inspired Orbit intro chime via Web Audio API:
 * routed through a DynamicsCompressor so it sounds full and clear with zero clipping.
 */
function playOrbitChime(ctx: AudioContext): AudioNode {
  const now = ctx.currentTime + 0.03;

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.setValueAtTime(-16, now);
  compressor.knee.setValueAtTime(18, now);
  compressor.ratio.setValueAtTime(6, now);
  compressor.attack.setValueAtTime(0.005, now);
  compressor.release.setValueAtTime(0.18, now);
  compressor.connect(ctx.destination);

  const master = ctx.createGain();
  master.gain.setValueAtTime(0.001, now);
  master.gain.linearRampToValueAtTime(0.85, now + 0.08);
  master.gain.setValueAtTime(0.85, now + 2.6);
  master.gain.exponentialRampToValueAtTime(0.001, now + 3.6);
  master.connect(compressor);

  // 1) Playful warm bounce pop (planet landing)
  const pop = ctx.createOscillator();
  const popGain = ctx.createGain();
  pop.type = "sine";
  pop.frequency.setValueAtTime(180, now + 0.05);
  pop.frequency.exponentialRampToValueAtTime(360, now + 0.22);
  pop.frequency.exponentialRampToValueAtTime(220, now + 0.42);
  popGain.gain.setValueAtTime(0.001, now + 0.05);
  popGain.gain.linearRampToValueAtTime(0.58, now + 0.12);
  popGain.gain.exponentialRampToValueAtTime(0.001, now + 0.52);
  pop.connect(popGain);
  popGain.connect(master);
  pop.start(now + 0.05);
  pop.stop(now + 0.56);

  // 2) Bright sparkling orbital chimes (C5 - E5 - G5 - B5 - D6 - E6)
  const chimes = [
    { freq: 523.25, t: 0.35, dur: 1.0, vol: 0.38 },
    { freq: 659.25, t: 0.58, dur: 1.05, vol: 0.38 },
    { freq: 783.99, t: 0.84, dur: 1.15, vol: 0.4 },
    { freq: 987.77, t: 1.12, dur: 1.25, vol: 0.36 },
    { freq: 1174.66, t: 1.38, dur: 1.4, vol: 0.34 },
    { freq: 1318.51, t: 1.62, dur: 1.5, vol: 0.28 },
  ];

  for (const n of chimes) {
    // Primary bell tone
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(n.freq, now + n.t);
    g.gain.setValueAtTime(0.001, now + n.t);
    g.gain.linearRampToValueAtTime(n.vol, now + n.t + 0.025);
    g.gain.exponentialRampToValueAtTime(0.001, now + n.t + n.dur);
    osc.connect(g);
    g.connect(master);
    osc.start(now + n.t);
    osc.stop(now + n.t + n.dur + 0.06);

    // Subtle upper harmonic shimmer
    const sh = ctx.createOscillator();
    const shg = ctx.createGain();
    sh.type = "sine";
    sh.frequency.setValueAtTime(n.freq * 2, now + n.t);
    shg.gain.setValueAtTime(0.001, now + n.t);
    shg.gain.linearRampToValueAtTime(n.vol * 0.22, now + n.t + 0.02);
    shg.gain.exponentialRampToValueAtTime(0.001, now + n.t + n.dur * 0.7);
    sh.connect(shg);
    shg.connect(master);
    sh.start(now + n.t);
    sh.stop(now + n.t + n.dur * 0.75);
  }

  // 3) Warm cinematic Cmaj9 swell on the "Orbit" title reveal
  const padNotes = [130.81, 196.0, 246.94, 293.66, 329.63, 392.0];
  for (const freq of padNotes) {
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const g = ctx.createGain();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(freq, now + 1.25);
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(480, now + 1.25);
    filter.frequency.exponentialRampToValueAtTime(1450, now + 2.15);
    filter.frequency.exponentialRampToValueAtTime(620, now + 3.4);
    g.gain.setValueAtTime(0.001, now + 1.25);
    g.gain.linearRampToValueAtTime(0.11, now + 1.85);
    g.gain.exponentialRampToValueAtTime(0.001, now + 3.55);
    osc.connect(filter);
    filter.connect(g);
    g.connect(master);
    osc.start(now + 1.25);
    osc.stop(now + 3.6);
  }

  return master;
}

/**
 * Pixar-inspired theatrical title intro themed around "ORBIT" with
 * loud, reliable Web Audio chime + automatic first-gesture unlock.
 */
export function OrbitIntro({ onComplete }: OrbitIntroProps) {
  const [exiting, setExiting] = useState(false);
  const [soundState, setSoundState] = useState<"playing" | "blocked" | "muted">("blocked");
  const masterNodeRef = useRef<AudioNode | null>(null);
  const playedThisMountRef = useRef(false);
  const mutedRef = useRef(false);

  const silenceCurrent = useCallback(() => {
    const node = masterNodeRef.current as GainNode | null;
    masterNodeRef.current = null;
    if (node && sharedCtx && sharedCtx.state === "running") {
      try {
        const t = sharedCtx.currentTime;
        node.gain.cancelScheduledValues(t);
        node.gain.setValueAtTime(Math.max(node.gain.value, 0.001), t);
        node.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
      } catch {
        // ignore if already stopped
      }
    }
  }, []);

  const triggerSound = useCallback(async (force = false) => {
    if (mutedRef.current && !force) return;
    if (playedThisMountRef.current && !force) return;
    const ctx = getAudioContext();
    if (!ctx) {
      setSoundState("muted");
      return;
    }

    try {
      if (ctx.state === "suspended") {
        await ctx.resume();
      }
      if (ctx.state !== "running") {
        setSoundState("blocked");
        return;
      }
      silenceCurrent();
      playedThisMountRef.current = true;
      mutedRef.current = false;
      masterNodeRef.current = playOrbitChime(ctx);
      setSoundState("playing");
    } catch {
      setSoundState("blocked");
    }
  }, [silenceCurrent]);

  useEffect(() => {
    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

    let unlocked = false;

    if (!prefersReduced) {
      void triggerSound(false);
    } else {
      setSoundState("muted");
    }

    // Auto-unlock sound reliably on the VERY FIRST click, tap, or keypress anywhere
    const handleFirstGesture = () => {
      if (unlocked || mutedRef.current || playedThisMountRef.current) return;
      unlocked = true;
      void triggerSound(false);
    };

    window.addEventListener("pointerdown", handleFirstGesture, { capture: true });
    window.addEventListener("keydown", handleFirstGesture, { capture: true });
    window.addEventListener("touchstart", handleFirstGesture, { capture: true });

    const exitDelay = prefersReduced ? 900 : 3400;
    const doneDelay = prefersReduced ? 1400 : 4200;

    const exitTimer = window.setTimeout(() => setExiting(true), exitDelay);
    const doneTimer = window.setTimeout(() => {
      onComplete();
    }, doneDelay);

    return () => {
      window.removeEventListener("pointerdown", handleFirstGesture, { capture: true });
      window.removeEventListener("keydown", handleFirstGesture, { capture: true });
      window.removeEventListener("touchstart", handleFirstGesture, { capture: true });
      window.clearTimeout(exitTimer);
      window.clearTimeout(doneTimer);
    };
  }, [onComplete, triggerSound]);

  const handleToggleSound = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (soundState === "playing") {
      mutedRef.current = true;
      silenceCurrent();
      setSoundState("muted");
    } else {
      mutedRef.current = false;
      void triggerSound(true);
    }
  };

  const handleSkip = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (exiting) return;
    silenceCurrent();
    setExiting(true);
    window.setTimeout(() => onComplete(), 420);
  };

  return (
    <div
      className={`oi-overlay ${exiting ? "oi-exit" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Relay intro animation"
    >
      {/* Warm twilight stars */}
      <div className="oi-stars" aria-hidden="true">
        <span className="oi-star" style={{ top: "16%", left: "18%", animationDelay: "0.1s" }} />
        <span className="oi-star oi-star-lg" style={{ top: "24%", left: "78%", animationDelay: "0.4s" }} />
        <span className="oi-star" style={{ top: "72%", left: "22%", animationDelay: "0.7s" }} />
        <span className="oi-star oi-star-sm" style={{ top: "64%", left: "84%", animationDelay: "0.2s" }} />
        <span className="oi-star oi-star-sm" style={{ top: "36%", left: "12%", animationDelay: "0.9s" }} />
        <span className="oi-star" style={{ top: "82%", left: "66%", animationDelay: "0.5s" }} />
        <span className="oi-star oi-star-sm" style={{ top: "14%", left: "58%", animationDelay: "1.1s" }} />
        <span className="oi-star oi-star-sm" style={{ top: "54%", left: "8%", animationDelay: "0.3s" }} />
        <span className="oi-star" style={{ top: "40%", left: "90%", animationDelay: "0.8s" }} />
      </div>

      {/* Warm atmospheric nebula glow */}
      <div className="oi-glow" aria-hidden="true" />

      {/* Center Pixar-style Orbit stage */}
      <div className="oi-stage">
        <div className="oi-system" aria-hidden="true">
          <div className="oi-ring oi-ring-back" />

          <div className="oi-planet-wrap">
            <div className="oi-planet">
              <span className="oi-planet-shine" />
              <span className="oi-planet-eyes">
                <i className="oi-eye" />
                <i className="oi-eye" />
              </span>
            </div>
            <div className="oi-planet-shadow" />
          </div>

          <div className="oi-ring oi-ring-front" />

          <div className="oi-orbit-track oi-orbit-emerald">
            <span className="oi-moon oi-moon-emerald" />
          </div>

          <div className="oi-orbit-track oi-orbit-amber">
            <span className="oi-moon oi-moon-amber" />
          </div>

          <div className="oi-burst">
            <span className="oi-spark oi-s1" />
            <span className="oi-spark oi-s2" />
            <span className="oi-spark oi-s3" />
            <span className="oi-spark oi-s4" />
          </div>
        </div>

        <div className="oi-title-wrap">
          <h1 className="oi-title">Relay</h1>
          <p className="oi-sub">Hire an AI team to build your project</p>
        </div>
      </div>

      {/* Warm bloom matching active theme */}
      <div className={`oi-bloom ${exiting ? "oi-bloom-on" : ""}`} aria-hidden="true" />

      <div className="oi-controls">
        <button
          type="button"
          className="oi-skip"
          onClick={handleToggleSound}
          aria-label={soundState === "playing" ? "Mute intro sound" : "Enable intro sound"}
        >
          {soundState === "playing"
            ? "🔊 Sound on"
            : soundState === "blocked"
              ? "🔇 Click for sound"
              : "🔇 Muted"}
        </button>
        <button type="button" className="oi-skip" onClick={handleSkip}>
          Skip intro
        </button>
      </div>
    </div>
  );
}
