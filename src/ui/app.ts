import { Engine } from '../audio/engine';
import { PRESETS, findPreset } from '../presets/presets';
import { settingsFromPreset } from '../presets/validate';
import { loadSettings, saveSettings } from '../state/settings';
import { el } from './controls';
import { mountOrb } from './orb';

export function mountApp(workletUrl: string): void {
  let settings = loadSettings();
  let compareUnmodulated = false;
  let transitioning = false;
  let levelHandle = 0;

  const engine = new Engine({ workletUrl });
  const playButton = must<HTMLButtonElement>('#play');
  const playLabel = must<HTMLElement>('#play-label');
  const status = must<HTMLElement>('#status');
  const masterInput = must<HTMLInputElement>('#master');
  const volumeValue = must<HTMLOutputElement>('#volume-value');
  const presetList = must<HTMLElement>('#preset-list');
  const presetBlurb = must<HTMLElement>('#preset-blurb');
  const comparison = must<HTMLElement>('#comparison');
  const modulation = must<HTMLInputElement>('#modulation');
  const modulationRate = must<HTMLElement>('#modulation-rate');
  const orbHost = must<HTMLElement>('#orb-host');
  const orb = mountOrb(orbHost, { rateHz: 0 });

  updateVolume();
  renderPresets();
  updateSoundControls();

  playButton.addEventListener('click', () => void togglePlay());

  masterInput.addEventListener('input', () => {
    settings = { ...settings, master: Number(masterInput.value) };
    updateVolume();
    engine.apply(settings, compareUnmodulated);
    saveSettings(settings);
  });

  modulation.addEventListener('change', () => {
    compareUnmodulated = !modulation.checked;
    engine.applyModulation(settings.modulation, compareUnmodulated);
    updateSoundControls();
  });

  document.addEventListener('keydown', (event) => {
    if (event.code !== 'Space' || event.repeat || event.defaultPrevented) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('input, select, textarea, button, summary, a, [contenteditable]')) return;
    event.preventDefault();
    void togglePlay();
  });

  async function togglePlay(): Promise<void> {
    if (transitioning) return;
    transitioning = true;
    playButton.setAttribute('aria-disabled', 'true');
    try {
      if (engine.isPlaying) {
        status.textContent = 'Stopping…';
        await engine.stop();
        status.textContent = 'Stopped';
        setPlaying(false);
      } else {
        status.textContent = 'Starting…';
        await engine.start(settings, compareUnmodulated);
        // Settings can change while the browser starts the audio device.
        engine.apply(settings, compareUnmodulated);
        status.textContent = 'Playing';
        setPlaying(true);
      }
    } catch {
      status.textContent = 'Audio could not start. Try playing again.';
      setPlaying(false);
    } finally {
      transitioning = false;
      playButton.removeAttribute('aria-disabled');
    }
  }

  function setPlaying(playing: boolean): void {
    playButton.dataset.playing = String(playing);
    playLabel.textContent = playing ? 'Stop sound' : 'Play sound';
    orb.setState(playing ? 'listening' : 'breathing');
    cancelAnimationFrame(levelHandle);
    if (playing) watchLevel();
    else orb.setLevel(0);
  }

  function watchLevel(): void {
    if (!engine.isPlaying) return;
    orb.setLevel(engine.level());
    levelHandle = requestAnimationFrame(watchLevel);
  }

  function updateVolume(): void {
    masterInput.value = String(settings.master);
    volumeValue.value = `${Math.round(settings.master * 100)}%`;
  }

  function updateSoundControls(): void {
    const hasModulation =
      settings.music.enabled && settings.modulation.enabled && settings.modulation.depth > 0;
    presetBlurb.textContent = findPreset(settings.presetId)?.blurb ?? '';
    comparison.hidden = !hasModulation;
    modulation.disabled = !hasModulation;
    modulation.checked = hasModulation && !compareUnmodulated;
    modulationRate.textContent = hasModulation ? `${settings.modulation.rate} Hz` : '';
  }

  function renderPresets(): void {
    for (const preset of PRESETS) {
      const radio = el('input', { type: 'radio', name: 'sound', value: preset.id });
      radio.checked = settings.presetId === preset.id;
      radio.addEventListener('change', () => {
        settings = {
          ...settingsFromPreset(preset.id),
          master: settings.master,
          timerMinutes: settings.timerMinutes,
          fadeOutOnTimer: settings.fadeOutOnTimer,
        };
        compareUnmodulated = false;
        engine.apply(settings);
        saveSettings(settings);
        updateSoundControls();
      });
      presetList.append(el('label', { class: 'preset' }, [radio, el('span', {}, [preset.name])]));
    }
  }
}

function must<T extends Element>(selector: string): T {
  const node = document.querySelector<T>(selector);
  if (!node) throw new Error(`missing element: ${selector}`);
  return node;
}
