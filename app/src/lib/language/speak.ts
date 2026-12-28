// Reading a language aloud, in the computer's own voices, or in Orchid's where
// the page has none (Linux).

/** Voices made for old times' sake or for fun, which sound nothing like a speaker. */
const ROBOTIC = /^(Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)\b|eloquence|novelty/i;

const synth = () => globalThis.speechSynthesis as SpeechSynthesis | undefined;

/** Voices' names for languages that go by another here. */
const SAME: Record<string, string> = { nb: "no", nn: "no", iw: "he", in: "id" };
/** Where a language's plainest voice is from, for those of several places. */
const HOME: Record<string, string> = { zh: "CN", fr: "FR", es: "ES" };

/** The best voice for `code`: a downloaded, better one before the one every Mac has. */
export function voiceFor(code: string, voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  const worth = (v: SpeechSynthesisVoice) => {
    const id = `${v.voiceURI} ${v.name}`;
    if (ROBOTIC.test(v.name) || ROBOTIC.test(v.voiceURI)) return 0;
    const home = v.lang.endsWith(HOME[code] ?? "") ? 0.5 : 0;
    return home + (/premium/i.test(id) ? 4 : /enhanced/i.test(id) ? 3 : v.default ? 2 : 1);
  };
  let best: SpeechSynthesisVoice | null = null;
  for (const voice of voices) {
    const [language, region] = voice.lang.split(/[-_]/);
    if ((SAME[language!.toLowerCase()] ?? language!.toLowerCase()) !== code || region === "HK") continue;
    if (!best || worth(voice) > worth(best)) best = voice;
  }
  return best;
}

/** Follow the voices there are: they can come a moment after they're first asked for. */
export function onVoices(listener: (voices: SpeechSynthesisVoice[]) => void): void {
  const speech = synth();
  if (!speech) return;
  listener(speech.getVoices());
  speech.addEventListener?.("voiceschanged", () => listener(speech.getVoices()));
}

/** Which speech is the latest: one before it says no more. */
let turn = 0;
let playing: AudioContext | null = null;

export function stopSpeaking() {
  turn++;
  synth()?.cancel();
  void playing?.close();
  playing = null;
}

/** Say `parts` one after another, in place of whatever is being said. */
export function speak(parts: readonly string[], voice: SpeechSynthesisVoice, onend: () => void) {
  stopSpeaking();
  const mine = turn;
  const say = (at: number) => {
    if (mine !== turn) return;
    const text = parts[at];
    if (text === undefined) return onend();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    utterance.onend = () => say(at + 1);
    utterance.onerror = () => {
      if (mine === turn) onend();
    };
    synth()?.speak(utterance);
  };
  say(0);
}

/** Play `parts` one after another, in place of whatever is being said. `sound`
 *  gives each one's; the next is asked for while one plays, so nothing waits. */
export function play(parts: readonly string[], sound: (text: string) => Promise<ArrayBuffer>, onend: (error?: unknown) => void) {
  stopSpeaking();
  const mine = turn;
  // Made at the click, which is what lets it play, however long the first takes.
  const context = (playing = new AudioContext());
  const get = (at: number) => {
    const text = parts[at];
    if (text === undefined) return null;
    const got = sound(text).then((wav) => context.decodeAudioData(wav));
    got.catch(() => {}); // Told of when its turn comes.
    return got;
  };
  const say = async () => {
    for (let at = 0, next = get(0); next; at++) {
      const buffer = await next;
      if (mine !== turn) return;
      next = get(at + 1);
      await new Promise((done) => {
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = done;
        source.start();
      });
    }
  };
  const end = (error?: unknown) => {
    if (mine !== turn) return;
    stopSpeaking();
    onend(error);
  };
  say().then(() => end(), end);
}
