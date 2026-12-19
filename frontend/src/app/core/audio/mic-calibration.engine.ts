import {
  MicCalibrationHint,
  MicCalibrationLiveTelemetry,
  MicCalibrationResult,
  MicCalibrationStage,
  MicCaptureMode,
  avgBandPower,
  clamp,
  emptyCalibrationTelemetry,
  percentile,
  roundHalf,
} from './mic-pitch.util';

/** Target vocal RMS that sits naturally over Kanta's -18 LUFS ReplayGain & padded MIDI mixes. */
const TARGET_CALIBRATED_VOCAL_DB = -16.5;
const ROOM_PHASE_MS = 1800;
const VOICE_WAIT_TIMEOUT_MS = 12000;
const TARGET_VOICED_MS = 2400;
const MAX_VOICE_PHASE_MS = 12000;
const MIN_BOOST_SNR_DB = 10;
const LIVE_EMIT_INTERVAL_MS = 55;

interface RoomBandPowerFloor {
  mud: number;
  core: number;
  presence: number;
  air: number;
}

export interface CalibrationStartContext {
  profileKey: string;
  deviceLabel: string;
  captureMode: MicCaptureMode;
  estimatedLatencyMs?: number;
}

export interface CalibrationFrameInput {
  now: number;
  rawDb: number;
  rawPeak: number;
  rmsLin: number;
  voiced: boolean;
  clarity: number;
  hz: number;
  analyser: AnalyserNode | null;
  freqBins: Float32Array<ArrayBuffer> | null;
  sampleRate: number;
}

export interface MicCalibrationCallbacks {
  onStageChange: (stage: MicCalibrationStage, message: string) => void;
  onProgress: (progress: number) => void;
  onLiveTelemetry?: (telemetry: MicCalibrationLiveTelemetry) => void;
  onComplete: (result: MicCalibrationResult, message: string) => void;
  onAbort: (message: string) => void;
}

function powerToMeter(pow: number): number {
  const db = 10 * Math.log10(Math.max(1e-12, pow));
  return clamp((db + 82) / 56, 0, 1);
}

/**
 * 2-stage guided studio calibration engine:
 * - Stage 1 (1.8s quiet): measures spike-resistant 25th-percentile room floor & 4-band noise spectrum.
 * - Stage 2 (2.4s active voiced time, pauses cleanly on breaths): computes Input Trim,
 *   clipping-immune pitch-notched 3-band Corrective Mic EQ, and gentle Auto Vocal Leveler.
 */
export class MicCalibrationEngine {
  private _stage: MicCalibrationStage = 'idle';
  private timer: ReturnType<typeof setInterval> | null = null;
  private phaseStartMs = 0;
  private lastFramePerfMs = 0;
  private lastEmitPerfMs = 0;

  private activeCtx: CalibrationStartContext | null = null;

  private roomDb: number[] = [];
  private roomMudPow: number[] = [];
  private roomCorePow: number[] = [];
  private roomPresPow: number[] = [];
  private roomAirPow: number[] = [];
  private roomFloorDb = -66;
  private roomFloorPow: RoomBandPowerFloor = {
    mud: 1e-10,
    core: 1e-10,
    presence: 1e-10,
    air: 1e-10,
  };

  private voicedAccumMs = 0;
  private voiceDb: number[] = [];
  private voiceCrestDb: number[] = [];
  private mudRelDb: number[] = [];
  private presenceRelDb: number[] = [];
  private airRelDb: number[] = [];
  private presenceSnrDb: number[] = [];
  private airSnrDb: number[] = [];
  private maxPeak = 0;
  private clippedFrames = 0;
  private lastClipPerfMs = 0;
  private lastVoiceActivePerfMs = 0;
  private smoothedBands: [number, number, number, number] = [0, 0, 0, 0];
  private currentHint: MicCalibrationHint = 'idle';

  constructor(private readonly callbacks: MicCalibrationCallbacks) {}

  get stage(): MicCalibrationStage {
    return this._stage;
  }

  get isRunning(): boolean {
    return this._stage !== 'idle';
  }

  start(ctx: CalibrationStartContext): void {
    this.clearTimer();
    this.activeCtx = ctx;

    this.roomDb = [];
    this.roomMudPow = [];
    this.roomCorePow = [];
    this.roomPresPow = [];
    this.roomAirPow = [];
    this.roomFloorDb = -66;
    this.roomFloorPow = { mud: 1e-10, core: 1e-10, presence: 1e-10, air: 1e-10 };

    this.voicedAccumMs = 0;
    this.voiceDb = [];
    this.voiceCrestDb = [];
    this.mudRelDb = [];
    this.presenceRelDb = [];
    this.airRelDb = [];
    this.presenceSnrDb = [];
    this.airSnrDb = [];
    this.maxPeak = 0;
    this.clippedFrames = 0;
    this.lastClipPerfMs = 0;
    this.lastVoiceActivePerfMs = 0;
    this.smoothedBands = [0, 0, 0, 0];
    this.currentHint = 'room-quiet';

    const now = performance.now();
    this.phaseStartMs = now;
    this.lastFramePerfMs = now;
    this.lastEmitPerfMs = 0;
    this._stage = 'room';

    this.callbacks.onProgress(0);
    this.callbacks.onStageChange('room', 'Stay quiet for 2 seconds to measure your room floor…');
    this.emitLiveTelemetry(now, false, true);

    this.timer = setInterval(() => this.tick(), 50);
  }

  cancel(message = ''): void {
    this.clearTimer();
    const wasRunning = this.isRunning;
    this._stage = 'idle';
    this.activeCtx = null;
    this.currentHint = 'idle';
    this.callbacks.onProgress(0);
    this.callbacks.onLiveTelemetry?.(emptyCalibrationTelemetry());
    if (wasRunning || message) {
      this.callbacks.onAbort(message);
    }
  }

  processFrame(input: CalibrationFrameInput): void {
    if (!this.isRunning) return;

    const dtMs = clamp(input.now - this.lastFramePerfMs, 0, 80);
    this.lastFramePerfMs = input.now;

    if (this._stage === 'room') {
      this.roomDb.push(input.rawDb);
      this.sampleRoomSpectrum(input.analyser, input.freqBins, input.sampleRate);
      this.currentHint = input.rawDb > -36 ? 'room-noisy' : 'room-quiet';
      this.emitLiveTelemetry(input.now, false);
      return;
    }

    const voiceGateDb = Math.max(-48, this.roomFloorDb + 8);
    const activeVoice = input.voiced && input.clarity >= 0.48 && input.rawDb >= voiceGateDb;

    if (this._stage === 'waiting-voice' && activeVoice) {
      this.phaseStartMs = input.now;
      this._stage = 'voice';
      this.callbacks.onStageChange(
        'voice',
        'Keep singing or speaking naturally at your normal distance…',
      );
    }

    if (this._stage === 'voice') {
      if (input.rawPeak > this.maxPeak) this.maxPeak = input.rawPeak;
      const frameClipped = input.rawPeak >= 0.95;
      if (frameClipped) {
        this.clippedFrames += 1;
        this.lastClipPerfMs = input.now;
      }

      if (activeVoice) {
        this.lastVoiceActivePerfMs = input.now;
        this.voicedAccumMs = Math.min(TARGET_VOICED_MS, this.voicedAccumMs + dtMs);
        this.voiceDb.push(input.rawDb);
        if (input.rmsLin > 1e-5 && input.rawPeak > input.rmsLin) {
          this.voiceCrestDb.push(20 * Math.log10(input.rawPeak / input.rmsLin));
        }

        // Skip distorted clipped frames when profiling spectral EQ so clipping harmonics don't skew clarity.
        this.sampleVoiceSpectrum(
          input.analyser,
          input.freqBins,
          input.sampleRate,
          input.hz > 0 ? input.hz : 0,
          !frameClipped,
        );

        if (input.now - this.lastClipPerfMs < 700) {
          this.currentHint = 'clipping';
        } else if (input.rawDb < -35 || input.rawDb - this.roomFloorDb < 11) {
          this.currentHint = 'too-quiet';
        } else {
          this.currentHint = 'good-level';
        }
      } else {
        this.sampleVisualBandsOnly(input.analyser, input.freqBins, input.sampleRate);
        if (input.now - this.lastClipPerfMs < 700) {
          this.currentHint = 'clipping';
        } else if (input.now - this.lastVoiceActivePerfMs > 900) {
          this.currentHint = 'waiting-voice';
        }
      }

      const voiceProgress = clamp(this.voicedAccumMs / TARGET_VOICED_MS, 0, 1);
      this.callbacks.onProgress(0.3 + 0.7 * voiceProgress);
      this.emitLiveTelemetry(input.now, activeVoice);

      if (this.voicedAccumMs >= TARGET_VOICED_MS) {
        this.finish();
      }
      return;
    }

    // Waiting-voice stage: keep visual bands alive.
    this.sampleVisualBandsOnly(input.analyser, input.freqBins, input.sampleRate);
    this.currentHint = 'waiting-voice';
    this.emitLiveTelemetry(input.now, false);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): void {
    const now = performance.now();

    if (this._stage === 'room') {
      const elapsed = now - this.phaseStartMs;
      this.callbacks.onProgress(0.3 * clamp(elapsed / ROOM_PHASE_MS, 0, 1));
      if (elapsed >= ROOM_PHASE_MS) {
        this.finalizeRoomPhase(now);
      }
      return;
    }

    if (this._stage === 'waiting-voice') {
      const waited = now - this.phaseStartMs;
      this.callbacks.onProgress(0.3);
      if (waited >= VOICE_WAIT_TIMEOUT_MS) {
        this.cancel('No voice detected — check your microphone input and try again.');
      }
      return;
    }

    if (this._stage === 'voice') {
      const elapsed = now - this.phaseStartMs;
      if (elapsed >= MAX_VOICE_PHASE_MS) {
        this.finish();
      }
    }
  }

  private finalizeRoomPhase(now: number): void {
    // 25th percentile rejects brief clicks/breaths during the quiet scan for an accurate room floor.
    this.roomFloorDb = this.roomDb.length ? percentile(this.roomDb, 0.25) : -66;
    this.roomFloorPow = {
      mud: this.roomMudPow.length ? Math.max(1e-12, percentile(this.roomMudPow, 0.25)) : 1e-10,
      core: this.roomCorePow.length ? Math.max(1e-12, percentile(this.roomCorePow, 0.25)) : 1e-10,
      presence: this.roomPresPow.length
        ? Math.max(1e-12, percentile(this.roomPresPow, 0.25))
        : 1e-10,
      air: this.roomAirPow.length ? Math.max(1e-12, percentile(this.roomAirPow, 0.25)) : 1e-10,
    };
    this.phaseStartMs = now;
    this._stage = 'waiting-voice';
    this.currentHint = 'waiting-voice';
    this.callbacks.onProgress(0.3);
    this.callbacks.onStageChange(
      'waiting-voice',
      'Now sing a chorus line or speak naturally into the mic…',
    );
    this.emitLiveTelemetry(now, false, true);
  }

  private smoothBands(mudPow: number, corePow: number, presPow: number, airPow: number): void {
    const raw: [number, number, number, number] = [
      powerToMeter(mudPow),
      powerToMeter(corePow),
      powerToMeter(presPow),
      powerToMeter(airPow),
    ];
    for (let i = 0; i < 4; i++) {
      const a = raw[i] > this.smoothedBands[i] ? 0.45 : 0.18;
      this.smoothedBands[i] = this.smoothedBands[i] * (1 - a) + raw[i] * a;
    }
  }

  private sampleVisualBandsOnly(
    analyser: AnalyserNode | null,
    freqBins: Float32Array<ArrayBuffer> | null,
    sr: number,
  ): void {
    if (!analyser || !freqBins) return;
    analyser.getFloatFrequencyData(freqBins);
    const fftSize = analyser.fftSize;
    const airHi = Math.min(11000, sr * 0.46);
    this.smoothBands(
      avgBandPower(freqBins, sr, fftSize, 110, 300),
      avgBandPower(freqBins, sr, fftSize, 300, 1200),
      avgBandPower(freqBins, sr, fftSize, 2400, 5200),
      avgBandPower(freqBins, sr, fftSize, 5800, airHi),
    );
  }

  private sampleRoomSpectrum(
    analyser: AnalyserNode | null,
    freqBins: Float32Array<ArrayBuffer> | null,
    sr: number,
  ): void {
    if (!analyser || !freqBins) return;
    analyser.getFloatFrequencyData(freqBins);
    const fftSize = analyser.fftSize;
    const airHi = Math.min(11000, sr * 0.46);

    const mudPow = avgBandPower(freqBins, sr, fftSize, 110, 300);
    const corePow = avgBandPower(freqBins, sr, fftSize, 300, 1200);
    const presPow = avgBandPower(freqBins, sr, fftSize, 2400, 5200);
    const airPow = avgBandPower(freqBins, sr, fftSize, 5800, airHi);

    this.roomMudPow.push(mudPow);
    this.roomCorePow.push(corePow);
    this.roomPresPow.push(presPow);
    this.roomAirPow.push(airPow);
    this.smoothBands(mudPow, corePow, presPow, airPow);
  }

  private sampleVoiceSpectrum(
    analyser: AnalyserNode | null,
    freqBins: Float32Array<ArrayBuffer> | null,
    sr: number,
    detectedHz: number,
    accumulateEq: boolean,
  ): void {
    if (!analyser || !freqBins) return;
    analyser.getFloatFrequencyData(freqBins);
    const fftSize = analyser.fftSize;
    const airHi = Math.min(11000, sr * 0.46);
    const floor = this.roomFloorPow;

    // Notch ±14% around the active fundamental so proximity-mud works accurately for Bass through Soprano.
    const mudPow = avgBandPower(freqBins, sr, fftSize, 110, 300, detectedHz, 0.14);
    const corePow = avgBandPower(freqBins, sr, fftSize, 300, 1200);
    const presPow = avgBandPower(freqBins, sr, fftSize, 2400, 5200);
    const airPow = avgBandPower(freqBins, sr, fftSize, 5800, airHi);
    this.smoothBands(mudPow, corePow, presPow, airPow);

    if (!accumulateEq) return;

    const coreSnr = corePow / Math.max(1e-12, floor.core);
    const coreClean = corePow - floor.core;
    if (coreSnr < 4 || coreClean <= 1e-10) return;

    const mudClean = Math.max(1e-12, mudPow - floor.mud);
    this.mudRelDb.push(10 * Math.log10(mudClean / coreClean));

    const presSnrDb = 10 * Math.log10(presPow / Math.max(1e-12, floor.presence));
    this.presenceSnrDb.push(presSnrDb);
    if (presSnrDb >= 6) {
      const presClean = Math.max(1e-12, presPow - floor.presence);
      this.presenceRelDb.push(10 * Math.log10(presClean / coreClean));
    }

    const airSnrDb = 10 * Math.log10(airPow / Math.max(1e-12, floor.air));
    this.airSnrDb.push(airSnrDb);
    if (airSnrDb >= 6) {
      const airClean = Math.max(1e-12, airPow - floor.air);
      this.airRelDb.push(10 * Math.log10(airClean / coreClean));
    }
  }

  private emitLiveTelemetry(now: number, voicedActive: boolean, force = false): void {
    if (!this.callbacks.onLiveTelemetry) return;
    if (!force && now - this.lastEmitPerfMs < LIVE_EMIT_INTERVAL_MS) return;
    this.lastEmitPerfMs = now;
    this.callbacks.onLiveTelemetry({
      hint: this.currentHint,
      bands: [
        this.smoothedBands[0],
        this.smoothedBands[1],
        this.smoothedBands[2],
        this.smoothedBands[3],
      ],
      roomFloorDb: this._stage === 'room' ? null : Math.round(this.roomFloorDb),
      voicedActive,
      voicedSeconds: Math.round((this.voicedAccumMs / 1000) * 10) / 10,
      targetVoicedSeconds: TARGET_VOICED_MS / 1000,
      clipped: this.clippedFrames > 2 || now - this.lastClipPerfMs < 700,
    });
  }

  private finish(): void {
    this.clearTimer();
    const ctx = this.activeCtx;
    this._stage = 'idle';
    this.activeCtx = null;
    this.currentHint = 'idle';
    this.callbacks.onProgress(1);

    if (!ctx || this.voiceDb.length < 8) {
      this.callbacks.onAbort('Not enough voice captured — sing closer to the mic and try again.');
      return;
    }

    const measuredVocalDb = percentile(this.voiceDb, 0.8);
    const noiseFloorDb = this.roomFloorDb;
    const snrDb = Math.max(0, Math.round((measuredVocalDb - noiseFloorDb) * 10) / 10);
    const appliedTrimDb = roundHalf(clamp(TARGET_CALIBRATED_VOCAL_DB - measuredVocalDb, -24, 12));
    const recommendedGateDb = Math.round(
      clamp(Math.min(measuredVocalDb - 12, noiseFloorDb + 7), -64, -32),
    );
    const clipped = this.maxPeak >= 0.96 || this.clippedFrames >= 3;

    let lowEqDb = 0;
    if (this.mudRelDb.length >= 4) {
      const medMud = percentile(this.mudRelDb, 0.5);
      if (medMud > -2.5) {
        lowEqDb = roundHalf(clamp((-2.5 - medMud) * 0.48, -4.5, 0));
      }
    }

    let presenceEqDb = 0;
    if (this.presenceRelDb.length >= 4) {
      const medPres = percentile(this.presenceRelDb, 0.5);
      const medPresSnr = this.presenceSnrDb.length ? percentile(this.presenceSnrDb, 0.5) : 0;
      const rawPres = roundHalf(clamp((-14.0 - medPres) * 0.42, -2.5, 3.0));
      presenceEqDb = rawPres > 0 && medPresSnr < MIN_BOOST_SNR_DB ? 0 : rawPres;
    }

    let airEqDb = 0;
    if (ctx.captureMode !== 'denoise' && this.airRelDb.length >= 4) {
      const medAir = percentile(this.airRelDb, 0.5);
      const medAirSnr = this.airSnrDb.length ? percentile(this.airSnrDb, 0.5) : 0;
      if (medAirSnr >= MIN_BOOST_SNR_DB) {
        airEqDb = roundHalf(clamp((-21.5 - medAir) * 0.3, 0, 2.5));
      }
    }

    const dynamicRangeDb = Math.max(
      2,
      Math.round((percentile(this.voiceDb, 0.92) - percentile(this.voiceDb, 0.3)) * 10) / 10,
    );
    const medCrestDb = this.voiceCrestDb.length ? percentile(this.voiceCrestDb, 0.5) : 12;
    const levelerThresholdDb = Math.round(
      clamp(-16 - Math.max(0, dynamicRangeDb - 6) * 0.45, -21, -13),
    );
    const levelerRatio =
      Math.round(
        clamp(
          1.6 + Math.max(0, dynamicRangeDb - 5) * 0.08 + Math.max(0, medCrestDb - 12) * 0.05,
          1.6,
          2.4,
        ) * 10,
      ) / 10;
    const levelerMakeupDb = Math.round(clamp((levelerRatio - 1.5) * 1.1, 0, 1.4) * 10) / 10;

    const result: MicCalibrationResult = {
      profileKey: ctx.profileKey,
      deviceLabel: ctx.deviceLabel,
      captureMode: ctx.captureMode,
      appliedTrimDb,
      measuredVocalDb: Math.round(measuredVocalDb * 10) / 10,
      noiseFloorDb: Math.round(noiseFloorDb * 10) / 10,
      snrDb,
      recommendedGateDb,
      lowEqDb,
      presenceEqDb,
      airEqDb,
      levelerThresholdDb,
      levelerRatio,
      levelerMakeupDb,
      dynamicRangeDb,
      clipped,
      ...(typeof ctx.estimatedLatencyMs === 'number' && Number.isFinite(ctx.estimatedLatencyMs)
        ? { measuredLatencyMs: Math.round(clamp(ctx.estimatedLatencyMs, 0, 250)) }
        : {}),
    };

    const sign = appliedTrimDb > 0 ? '+' : '';
    const message = clipped
      ? `Calibrated (${sign}${appliedTrimDb} dB trim, ${Math.round(snrDb)} dB SNR) — lower Windows mic gain slightly to avoid clipping.`
      : `Calibrated for ${ctx.captureMode} (${sign}${appliedTrimDb} dB trim · ${Math.round(snrDb)} dB SNR · ${levelerRatio}:1 leveler).`;

    this.callbacks.onComplete(result, message);
  }
}