<script lang="ts" module>
  /** One watcher for every player: each pauses while it can't be seen. */
  const shown = new WeakMap<Element, (visible: boolean) => void>();
  const watcher =
    typeof IntersectionObserver === "undefined"
      ? null
      : new IntersectionObserver((entries) => {
          for (const entry of entries) shown.get(entry.target)?.(entry.isIntersecting);
        });
</script>

<script lang="ts">
  // A video a run rendered (a manim scene), playing muted on a loop, with the
  // app's own controls in place of the browser's: play/pause, the app's
  // slider to scrub, sound on/off (only for a video with sound), full
  // screen. They show over its foot under the pointer, and stay while it is
  // paused. Clicking the video plays or pauses it; in full screen, Space
  // does, and ←/→ skip. Scrolled away (or in a hidden editor) it pauses, and
  // plays on when back, unless it was paused by hand. Until its first frame
  // it is a frame of its likely shape (manim's 16:9) with a spinner, not an
  // empty video's small black box; one that can't load stays that frame.
  import Slider from "../primitives/Slider.svelte";
  import Icon from "./Icon.svelte";

  let { src, alt }: { src: string; alt: string } = $props();

  let player: HTMLDivElement;
  let video: HTMLVideoElement;
  let paused = $state(true);
  /** Where it is, from `timeupdate` (a few times a second): `bind:currentTime`
   *  would redraw the slider every frame while it loops, seen or not. */
  let time = $state(0);
  let duration = $state(0);
  let full = $state(false);
  let ready = $state(false);
  let failed = $state(false);
  let muted = $state(true);
  let audible = $state(false);
  const playLabel = $derived(paused ? "Play" : "Pause");
  const fullLabel = $derived(full ? "Exit full screen" : "Full screen");
  const muteLabel = $derived(muted ? "Unmute" : "Mute");
  const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  const position = $derived(`${clock(time)} of ${clock(duration || 0)}`);
  /** The player itself fills the screen where WebKit allows it; else the
   *  video does, as WebKit shows videos. */
  const fullscreen = typeof document !== "undefined" && (document.fullscreenEnabled || "webkitEnterFullscreen" in HTMLVideoElement.prototype);

  /** Paused by hand: coming back into view doesn't play it. */
  let held = false;

  /** Play, if it can: one that won't load, or is paused while it loads, says no. */
  const play = () => video.play().catch(() => {});

  function toggle() {
    held = !video.paused;
    if (held) video.pause();
    else void play();
  }

  /** Whether the video has a sound track (most scenes have none). */
  function hearAudio() {
    const v = video as HTMLVideoElement & { audioTracks?: { length: number }; mozHasAudio?: boolean; webkitAudioDecodedByteCount?: number };
    audible ||= (v.audioTracks?.length ?? 0) > 0 || !!v.mozHasAudio || (v.webkitAudioDecodedByteCount ?? 0) > 0;
  }

  function seek(by: number) {
    video.currentTime = time = Math.min(duration || 0, Math.max(0, video.currentTime + by));
  }

  /** In full screen the keys are the player's, not the note's behind it. */
  function onKey(e: KeyboardEvent) {
    if (!full || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement;
    if (e.key === " " && !target.closest("button")) toggle();
    else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && target.tagName !== "INPUT") seek(e.key === "ArrowLeft" ? -5 : 5);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  /** What had the keys before full screen (the note's editor), given back after. */
  let before: HTMLElement | null = null;
  function onFullChange() {
    full = document.fullscreenElement === player;
    if (full) {
      before = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      player.focus();
    } else if (player.contains(document.activeElement)) before?.focus({ preventScroll: true });
  }

  // Not delegated as Svelte's handlers are: the editor holding it hears keys first.
  $effect(() => {
    player.addEventListener("keydown", onKey);
    return () => player.removeEventListener("keydown", onKey);
  });

  $effect(() => {
    shown.set(video, (visible) => {
      if (!visible) video.pause();
      else if (!held) void play();
    });
    watcher?.observe(video);
    return () => {
      watcher?.unobserve(video);
      shown.delete(video);
    };
  });

  function toggleFull() {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else if (document.fullscreenEnabled) player.requestFullscreen().catch(() => {});
    else (video as HTMLVideoElement & { webkitEnterFullscreen(): void }).webkitEnterFullscreen();
  }
</script>

<div class="player" class:paused class:loading={!ready || failed} tabindex="-1" bind:this={player} onfullscreenchange={onFullChange}>
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions -->
  <video
    bind:this={video}
    {src}
    autoplay
    loop
    muted
    playsinline
    aria-label={alt}
    bind:paused
    bind:duration
    onvolumechange={() => (muted = video.muted)}
    ontimeupdate={() => {
      time = video.currentTime;
      if (!audible) hearAudio();
    }}
    onloadedmetadata={hearAudio}
    onloadeddata={() => {
      ready = true;
      hearAudio();
    }}
    onerror={() => (failed = true)}
    onclick={toggle}
  ></video>
  {#if !ready && !failed}<div class="spinner"></div>{/if}
  <div class="controls">
    <button class="icon-button" aria-label={playLabel} onclick={toggle}>
      <Icon name={paused ? "play" : "pause"} />
    </button>
    <span class="seek">
      <Slider min={0} max={duration || 1} step={0.01} value={time} label="Position" valuetext={position} onchange={(t) => (video.currentTime = time = t)} />
    </span>
    {#if audible}
      <button class="icon-button" aria-label={muteLabel} onclick={() => (video.muted = muted = !muted)}>
        <Icon name={muted ? "volume-x" : "volume"} />
      </button>
    {/if}
    {#if fullscreen}
      <button class="icon-button" aria-label={fullLabel} onclick={toggleFull}>
        <Icon name={full ? "minimize" : "maximize"} />
      </button>
    {/if}
  </div>
</div>

<style>
  .player {
    position: relative;
    width: fit-content;
    max-width: 100%;
    margin: 0 auto;
    overflow: hidden;
    border-radius: var(--player-radius, var(--radius-md));
    background: #000;
  }
  video {
    display: block;
    max-width: 100%;
    max-height: var(--player-max-height, none);
    cursor: pointer;
  }
  .player:focus {
    outline: none;
  }
  .player.loading {
    width: 100%;
    max-height: var(--player-max-height, none);
    aspect-ratio: 16 / 9;
    background: var(--code-block-bg);
  }
  .player.loading video {
    position: absolute;
    visibility: hidden;
  }
  .player.loading .controls {
    display: none;
  }
  .spinner {
    position: absolute;
    top: 50%;
    left: 50%;
    translate: -50% -50%;
  }
  /* A card on the page's colour, as the app's other floating bars are. */
  .controls {
    position: absolute;
    right: 8px;
    bottom: 8px;
    left: 8px;
    display: flex;
    align-items: center;
    gap: var(--gap);
    padding: 2px 4px;
    border-radius: var(--radius-lg);
    background: var(--bg);
    box-shadow: var(--shadow-card);
    opacity: 0;
    transition: opacity 120ms;
  }
  .player:hover .controls,
  .player.paused .controls,
  .controls:focus-within {
    opacity: 1;
  }
  .seek {
    display: flex;
    flex: 1;
    min-width: 0;
  }
  .player:fullscreen {
    border-radius: 0;
  }
  .player:fullscreen video {
    width: 100%;
    height: 100%;
    max-height: none;
    object-fit: contain;
  }
  .player:fullscreen .controls {
    max-width: 640px;
    margin-inline: auto;
  }
</style>
