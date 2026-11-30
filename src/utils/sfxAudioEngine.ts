import { getSfxBlobIDB, HARD_MAX_SFX_PCT, SfxPlan } from './sfxStore';

export interface ActiveSfxPlaybackEngine {
  stop: () => void;
}

export interface TimelineSpeechWindow {
  start: number;
  end: number;
}

/**
 * Compute linear gain strictly capped under HARD_MAX_SFX_PCT (0.45) relative to narrator (1.0),
 * with smooth auto-ducking reduction whenever narration speech is active.
 */
export function computeSfxGainLinear(
  clipVolumePct: number,
  masterSfxPct: number,
  maxSfxPct: number,
  duckingEnabled: boolean,
  isNarratorSpeaking: boolean
): number {
  const hardRatio = Math.min(HARD_MAX_SFX_PCT, Math.max(5, maxSfxPct)) / 100;
  const clipRatio = Math.min(hardRatio, Math.max(0.01, clipVolumePct / 100));
  const masterScale = Math.max(0, Math.min(2, masterSfxPct / 25));
  const raw = Math.min(hardRatio, clipRatio * masterScale);
  const duckMultiplier = duckingEnabled && isNarratorSpeaking ? 0.55 : 1.0;
  return Math.max(0.015, Math.min(0.45, raw * duckMultiplier));
}

export async function startWebAudioSfxMix(params: {
  audioCtx: AudioContext;
  startSec: number;
  plan: SfxPlan;
  speechWindows: TimelineSpeechWindow[];
  narrationBuffer: AudioBuffer | null;
}): Promise<ActiveSfxPlaybackEngine> {
  const { audioCtx, startSec, plan, speechWindows, narrationBuffer } = params;
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume().catch(() => {});
  }

  const sources: AudioBufferSourceNode[] = [];
  let stopped = false;
  const baseTime = audioCtx.currentTime;

  if (narrationBuffer && startSec < narrationBuffer.duration) {
    const narrSrc = audioCtx.createBufferSource();
    narrSrc.buffer = narrationBuffer;
    const narrGain = audioCtx.createGain();
    narrGain.gain.value = 1.0;
    narrSrc.connect(narrGain);
    narrGain.connect(audioCtx.destination);
    narrSrc.start(baseTime, Math.max(0, startSec));
    sources.push(narrSrc);
  }

  const duePlacements = plan.placements.filter(
    (pl) => pl.timeSec + Math.max(0.5, pl.duration || 1.5) > startSec
  );

  for (const pl of duePlacements) {
    try {
      const blob = await getSfxBlobIDB(pl.sfxId);
      if (!blob || stopped) continue;
      const arr = await blob.arrayBuffer();
      const decoded = await audioCtx.decodeAudioData(arr);
      if (stopped) continue;

      const src = audioCtx.createBufferSource();
      src.buffer = decoded;

      const isSpeaking = speechWindows.some(
        (w) => pl.timeSec >= w.start && pl.timeSec <= w.end
      );
      const gainNode = audioCtx.createGain();
      gainNode.gain.value = computeSfxGainLinear(
        pl.volumePct,
        plan.masterSfxPct,
        plan.maxSfxPct,
        plan.duckingEnabled,
        isSpeaking
      );

      src.connect(gainNode);
      gainNode.connect(audioCtx.destination);

      const offsetIntoClip = Math.max(0, startSec - pl.timeSec);
      const delaySec = Math.max(0, pl.timeSec - startSec);
      src.start(baseTime + delaySec, offsetIntoClip);
      sources.push(src);
    } catch {
      // Skip unplayable clip gracefully
    }
  }

  return {
    stop: () => {
      stopped = true;
      for (const s of sources) {
        try {
          s.stop();
          s.disconnect();
        } catch {
          // ignore already-stopped node
        }
      }
    },
  };
}
