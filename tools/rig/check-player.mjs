// Run against the Vite dev server: node tools/rig/check-player.mjs [url]
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const url = process.argv[2] ?? 'http://localhost:5173/';
try {
  const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  desktop.on('pageerror', (error) => errors.push(error.message));
  await desktop.goto(url);

  // Capture the live graph so the Play/Stop assertions check audio as well as UI.
  await desktop.evaluate(() => {
    const NativeContext = window.AudioContext;
    window.AudioContext = class extends NativeContext {
      constructor() {
        super();
        window.playerContext = this;
        window.playerAnalyser = this.createAnalyser();
      }

      createDynamicsCompressor() {
        const compressor = super.createDynamicsCompressor();
        compressor.connect(window.playerAnalyser);
        return compressor;
      }
    };
  });
  async function expectAudio() {
    await desktop.waitForFunction(() => {
      const analyser = window.playerAnalyser;
      if (!analyser || window.playerContext.state !== 'running') return false;
      const data = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(data);
      return data.some((sample) => Math.abs(sample) > 0.0003);
    });
  }

  const render = await desktop.evaluate(async () => {
    const { ModulationStage } = await import('/src/audio/modulation.ts');

    async function measure(depth, compareUnmodulated) {
      const sampleRate = 48000;
      const context = new OfflineAudioContext(1, 2 * sampleRate, sampleRate);
      const stage = new ModulationStage(context);
      const tone = context.createOscillator();
      tone.frequency.value = 4000;
      tone.connect(stage.input);
      stage.output.connect(context.destination);
      stage.start();
      stage.set(depth, 16, 0, compareUnmodulated);
      tone.start();

      // A settled one-second window contains an integer number of cycles.
      const samples = (await context.startRendering()).getChannelData(0).subarray(sampleRate);
      function amplitude(frequency) {
        let real = 0;
        let imag = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const phase = (2 * Math.PI * frequency * i) / sampleRate;
          real += samples[i] * Math.cos(phase);
          imag += samples[i] * Math.sin(phase);
        }
        return (2 * Math.hypot(real, imag)) / samples.length;
      }

      return {
        carrier: amplitude(4000),
        sidebands: [amplitude(3984), amplitude(4016)],
        rms: Math.sqrt(samples.reduce((sum, sample) => sum + sample ** 2, 0) / samples.length),
      };
    }

    return {
      zero: await measure(0, false),
      on: await measure(0.6, false),
      off: await measure(0.6, true),
    };
  });

  for (const [actual, expected] of [
    [render.zero.carrier, 1],
    [render.on.carrier, 0.7],
    [render.on.sidebands[0], 0.15],
    [render.on.sidebands[1], 0.15],
    [render.off.sidebands[0], 0],
    [render.off.sidebands[1], 0],
    [render.off.rms, render.on.rms],
  ]) {
    assert.ok(Math.abs(actual - expected) < 0.01, `Expected ${expected}; measured ${actual}`);
  }
  console.log('Modulation graph passed', JSON.stringify(render));

  const play = desktop.getByRole('button', { name: 'Play sound' });
  const stop = desktop.getByRole('button', { name: 'Stop sound' });
  const modulation = desktop.getByRole('switch');
  await play.click();
  await stop.waitFor();
  await expectAudio();
  await modulation.click();
  assert.equal(await modulation.isChecked(), false);
  await expectAudio();
  assert.equal(await desktop.evaluate(() => window.playerContext.state), 'running');
  await modulation.click();
  assert.equal(await modulation.isChecked(), true);
  await stop.click();
  await play.waitFor();
  assert.equal(await desktop.evaluate(() => window.playerContext.state), 'suspended');
  await play.click();
  await stop.waitFor();
  await expectAudio();
  await desktop.getByText('Pink noise', { exact: true }).click();
  assert.equal(await modulation.isVisible(), false);
  await expectAudio();
  await desktop.getByText('Soft ambient', { exact: true }).click();
  assert.equal(await modulation.isChecked(), true);
  await expectAudio();
  await desktop.getByText('About the sound and the science', { exact: true }).click();
  assert.equal(await desktop.getByRole('link', { name: 'Read the study' }).isVisible(), true);
  assert.deepEqual(errors, []);

  const phone = await browser.newPage({
    viewport: { width: 360, height: 780 },
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  });
  await phone.goto(url);
  await phone.getByRole('radio', { name: 'Warm ambient' }).waitFor();
  assert.equal(
    await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    true,
    'Phone layout should fit the viewport',
  );
  console.log('Desktop playback, modulation, restart, presets and phone layout passed');
} finally {
  await browser.close();
}
