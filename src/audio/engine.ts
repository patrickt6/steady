import { SAFETY_CEILING, fadeSeconds } from './gain';
import { ramp } from './layer';
import { ModulationStage } from './modulation';
import { MusicBed } from './music';
import { NoiseLayer } from './noise';
import type { Settings } from '../state/types';

export interface EngineOptions {
  /** URL of the noise worklet module. */
  workletUrl: string;
  fadeIn?: number;
  fadeOut?: number;
}

/**
 * Owns the AudioContext and the signal chain.
 *
 *   music bed -> modulation stage --.
 *                                    >-- master gain -> limiter -> output
 *   noise ---------------------------'
 *
 * The music goes through the modulation stage and the noise does not. The
 * studies modulated music, so that is what gets modulated here. Modulated noise
 * is a different thing that nobody in the reference list tested.
 *
 * The compressor controls digital peaks. Listening level also depends on
 * the device and its volume setting.
 */
export class Engine {
  private context: AudioContext | null = null;
  private master: GainNode | null = null;
  private modulation: ModulationStage | null = null;
  private music: MusicBed | null = null;
  private noise: NoiseLayer | null = null;
  private playing = false;
  private usingWorklet = false;

  /**
   * A tap for reading the signal, for the orb to react to. It listens to the
   * master gain but does not feed forward into it, so it can never change what
   * is heard. The buffer and the smoothed level are kept around and reused so
   * that reading the level on every animation frame does not allocate.
   */
  private analyser: AnalyserNode | null = null;
  private analyserBuffer: Uint8Array<ArrayBuffer> | null = null;
  private smoothedLevel = 0;

  constructor(private readonly options: EngineOptions) {}

  get isPlaying(): boolean {
    return this.playing;
  }

  /** True once running, and only then, whether the worklet path is in use. */
  get workletActive(): boolean {
    return this.usingWorklet;
  }

  /** The live AudioContext, if there is one. The headphone check borrows it. */
  get audioContext(): AudioContext | null {
    return this.context;
  }

  /**
   * Build the graph. Must be called from a user gesture: browsers will not let
   * an AudioContext start on its own, and quite rightly.
   */
  async start(settings: Settings, compareUnmodulated = false): Promise<void> {
    if (this.playing) return;

    if (!this.context) {
      const context = new AudioContext();
      const master = context.createGain();
      master.gain.value = 0;

      const limiter = context.createDynamicsCompressor();
      limiter.threshold.value = -6;
      limiter.knee.value = 0;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.25;

      master.connect(limiter).connect(context.destination);

      const analyser = context.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0;
      master.connect(analyser);
      this.analyser = analyser;
      this.analyserBuffer = new Uint8Array(new ArrayBuffer(analyser.fftSize));

      const workletNode = await NoiseLayer.createWorklet(context, this.options.workletUrl);
      this.usingWorklet = workletNode !== null;

      this.music = new MusicBed(context);
      this.modulation = new ModulationStage(context);
      this.noise = new NoiseLayer(context, workletNode);

      this.music.output.connect(this.modulation.input);
      this.modulation.output.connect(master);
      this.noise.output.connect(master);

      this.context = context;
      this.master = master;
    }

    await this.context.resume();

    this.modulation?.start();
    this.noise?.start();
    this.apply(settings, compareUnmodulated);

    if (this.master) {
      const now = this.context.currentTime;
      ramp(this.master.gain, SAFETY_CEILING, now, fadeSeconds(this.options.fadeIn ?? 1.2));
    }
    this.playing = true;
  }

  /** Fade out, then suspend. Never a hard cut. */
  async stop(): Promise<void> {
    if (!this.playing || !this.context || !this.master) return;
    const seconds = fadeSeconds(this.options.fadeOut ?? 1.2);
    ramp(this.master.gain, 0, this.context.currentTime, seconds);
    this.playing = false;

    const context = this.context;
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000 + 60));
    this.music?.stop();
    if (!this.playing) await context.suspend();
  }

  /** Push settings into a running graph. Safe to call before start. */
  apply(settings: Settings, compareUnmodulated = false): void {
    this.music?.update(settings.music, settings.master);
    this.noise?.update(settings.noise, settings.master);

    this.applyModulation(settings.modulation, compareUnmodulated);
  }

  applyModulation(settings: Settings['modulation'], compareUnmodulated: boolean): void {
    if (this.modulation && this.context) {
      const now = this.context.currentTime;
      const depth = settings.enabled ? settings.depth : 0;
      this.modulation.set(depth, settings.rate, now, compareUnmodulated);
      this.modulation.setCrossover(settings.crossover, now);
    }
  }

  /**
   * The current output level, as a number from 0 to 1, for something visual to
   * react to. It is RMS taken from the time domain samples off the analyser
   * tap, not the raw sample values: RMS tracks how loud the signal sounds
   * better than a peak reading does, because a peak reading is dominated by
   * whichever single sample happens to be largest.
   *
   * Two smoothing steps sit on top of that. First `getByteTimeDomainData`
   * already draws from a running buffer rather than one instant, because the
   * analyser's `smoothingTimeConstant` is left off (set to 0) so the RMS is
   * computed fresh from the current buffer, then a small exponential average
   * is applied here so that frame to frame changes do not look jittery. The
   * loudest the master ever gets is `SAFETY_CEILING`, which is a fraction of
   * full scale, so the raw RMS is small; a display multiplier brings it up to
   * something that actually moves on screen without ever exceeding 1.
   *
   * Returns 0 when the engine is not playing, so a caller does not need to
   * check `isPlaying` separately before asking for a level.
   */
  level(): number {
    if (!this.playing || !this.analyser || !this.analyserBuffer) {
      this.smoothedLevel = 0;
      return 0;
    }

    this.analyser.getByteTimeDomainData(this.analyserBuffer);

    let sumOfSquares = 0;
    for (let i = 0; i < this.analyserBuffer.length; i += 1) {
      // Byte samples are centred on 128, so shift to a -1..1 range first.
      const sample = (this.analyserBuffer[i] - 128) / 128;
      sumOfSquares += sample * sample;
    }
    const rms = Math.sqrt(sumOfSquares / this.analyserBuffer.length);

    // A display scale, not a measurement: it turns the quiet RMS that the
    // safety-capped master produces into a level that visibly moves, and it
    // is clamped so a loud moment never sends the level past 1.
    const displayScale = 4;
    const target = Math.min(1, rms * displayScale);

    const smoothing = 0.2;
    this.smoothedLevel += (target - this.smoothedLevel) * smoothing;
    return this.smoothedLevel;
  }

  async dispose(): Promise<void> {
    this.music?.dispose();
    this.modulation?.dispose();
    this.noise?.dispose();
    this.master?.disconnect();
    this.analyser?.disconnect();
    this.analyser = null;
    this.analyserBuffer = null;
    this.smoothedLevel = 0;
    await this.context?.close();
    this.context = null;
    this.master = null;
    this.playing = false;
  }
}
