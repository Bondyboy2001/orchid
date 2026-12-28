import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { codeOf } from "./names";
import { dayOf, daysAfter, daysBetween, daysUntil, type Memory, remember } from "./schedule";
import { play, stopSpeaking, voiceFor } from "./speak";
import { around, headword, meaningOf, plainText, proseOf, sameWord, sentenceAt, sentencesOf, tidyTranslation, wordsIn, writtenIn } from "./text";
import { askFor, differences, readAnswer, together } from "./correct";
import { EMPTY_LANGUAGE, WordList } from "./words";

describe("which language a file is for", () => {
  test("its name says, in English or its own, alone or in a longer name", () => {
    expect(["Spanish", "español", "Spanish verbs", "日本語", "Mandarin", "GERMAN"].map(codeOf)).toEqual(["es", "es", "es", "ja", "zh", "de"]);
    expect(codeOf("Klingon")).toBeNull();
  });
});

describe("schedule", () => {
  // What ts-fsrs 5 makes of the same answers (short-term steps and fuzz off).
  test.each([
    ["GGGG", [0, 3, 14, 57], [[2.3065, 2.1181], [13.8269, 2.1112], [56.9567, 2.1043], [196.2353, 2.0975]]],
    ["AGGG", [0, 1, 3, 8], [[0.212, 6.4133], [1.8868, 6.4021], [7.6382, 6.3909], [21.6078, 6.3798]]],
    ["GGAGG", [0, 3, 14, 2, 5], [[2.3065, 2.1181], [13.8269, 2.1112], [1.7264, 7.3922], [5.1238, 7.3801], [12.603, 7.3679]]],
  ])("%s goes as FSRS has it", (grades, days, expected) => {
    let memory: Memory | null = null;
    const got = [...grades].map((g, i) => (memory = remember(memory, g === "A" ? "again" : "good", days[i]!)));
    got.forEach((m, i) => {
      expect(m.stability).toBeCloseTo(expected[i]![0]!, 3);
      expect(m.difficulty).toBeCloseTo(expected[i]![1]!, 3);
    });
  });

  test("days are whole, over a clock change and a year's end", () => {
    expect(daysAfter("2026-12-30", 3)).toBe("2027-01-02");
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2);
    expect(dayOf(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(daysUntil({ stability: 0.2, difficulty: 5 })).toBe(1);
  });
});

describe("a word list", () => {
  const list = new WordList(new WordList(EMPTY_LANGUAGE).add({ Word: "queso", Translation: "cheese" }));

  test("words are added, changed and taken out, as plain lines", () => {
    expect(list.size).toBe(1);
    expect(list.add({ Word: "pan", Translation: "bread", Example: "Compra\tpan\ny queso." })).toBe(
      `${EMPTY_LANGUAGE}queso\tcheese\npan\tbread\tCompra pan y queso.\n`,
    );
    expect(list.set(1, { Notes: "el queso" })).toContain("queso\tcheese\t\tel queso\n");
    expect(list.remove(1)).toBe(EMPTY_LANGUAGE);
    expect(new WordList(list.insert(1)).get(2, "Word")).toBe("queso");
    expect(new WordList(list.clear([1], 1, 1)).get(1, "Translation")).toBe("");
    expect(list.byWord().get("queso")).toBe(1);
    const graded = new WordList(list.grade(1, "good", new Date()));
    expect(new WordList(graded.remove(1)).restore(graded.line(1))).toBe(graded.set(1, {}));
  });

  test("columns are found by name, and others kept as they are", () => {
    const other = new WordList("Topic\tTranslation\tWord\nfood\tcheese\tqueso\n");
    expect(other.get(1, "Word")).toBe("queso");
    expect(other.set(1, { Translation: "a cheese" }).split("\n")[1]).toBe("food\ta cheese\tqueso");
  });

  test("a list with no names, an empty file and Windows line ends all open", () => {
    expect(new WordList("queso\tcheese").get(1, "Translation")).toBe("cheese");
    expect(new WordList("").size).toBe(0);
    expect(new WordList("Word\tTranslation\r\nqueso\tcheese\r\n").get(1, "Translation")).toBe("cheese");
  });

  test("a review puts the word off, and it's asked again only then", () => {
    const now = new Date(2026, 11, 25);
    expect(list.due("2026-12-25")).toEqual({ due: [], fresh: [1], begun: 0 });
    const good = new WordList(list.grade(1, "good", now));
    expect([good.get(1, "Reviewed"), good.get(1, "Due")]).toEqual(["2026-12-25", "2026-12-27"]);
    expect(good.due("2026-12-26")).toEqual({ due: [], fresh: [], begun: 0 });
    expect(good.due("2026-12-27")).toEqual({ due: [1], fresh: [], begun: 0 });
    expect(good.due("2026-12-25").begun).toBe(1);
    const missed = new WordList(good.grade(1, "again", new Date(2026, 11, 27)));
    expect(missed.get(1, "Due")).toBe("2026-12-28");
  });

  test("the longest overdue comes first, and a word with no translation isn't asked", () => {
    const text = "Word\tTranslation\tDue\na\tA\t2026-12-20\nb\tB\t2026-12-01\nc\t\t\nd\tD\t\nD\tD\t\n";
    expect(new WordList(text).due("2026-12-25")).toEqual({ due: [2, 1], fresh: [4], begun: 0 });
  });
});

describe("words in a text", () => {
  const texts = (text: string, code: string) => wordsIn(text, code).map((w) => w.text);

  test("numbers and punctuation aren't words; joined words come apart", () => {
    expect(texts("¿Compró 3 panes? Sí.", "es")).toEqual(["Compró", "panes", "Sí"]);
    expect(texts("L'homme n’est pas là aujourd'hui.", "fr")).toEqual(["L'", "homme", "n’", "est", "pas", "là", "aujourd'hui"]);
    expect(texts("私は学生です。", "ja").length).toBeGreaterThan(2);
  });

  test("a word's sentence, and the word without its sentence's capital", () => {
    const text = "Compra pan. Las calles están vacías. Fin.";
    const word = wordsIn(text, "es").find((w) => w.text === "Las")!;
    const sentence = sentenceAt(text, word.from, "es");
    expect(sentence.text).toBe("Las calles están vacías.");
    expect(headword({ ...word, from: word.from - sentence.from }, sentence, "es")).toBe("las");
    const name = wordsIn("Hoy Lucía camina.", "es")[1]!;
    expect(headword(name, sentenceAt("Hoy Lucía camina.", 4, "es"), "es")).toBe("Lucía");
  });

  test("a translation loses the capital a sentence gives it", () => {
    expect(tidyTranslation("Early morning.", "madrugada")).toBe("early morning");
    expect(tidyTranslation("I walk", "camino")).toBe("I walk");
    expect(tidyTranslation("House", "Haus")).toBe("House");
  });

  test("Japanese verbs are whole, and particles stay apart", () => {
    expect(texts("昨日、友達と一緒に映画を見ました。", "ja")).toEqual(["昨日", "友達", "と", "一緒", "に", "映画", "を", "見ました"]);
    expect(texts("とても面白かったです。", "ja")).toEqual(["とても", "面白かった", "です"]);
    expect(texts("日本語を勉強しています。", "ja").at(-1)).toBe("勉強しています");
  });

  test("a title's full stop doesn't end the sentence", () => {
    const text = "El Sr. García llegó. Fin. Nada más.";
    const at = text.indexOf("García");
    const sentence = sentenceAt(text, at, "es");
    expect(sentence).toMatchObject({ text: "El Sr. García llegó.", from: 0 });
    expect(headword({ text: "García", from: at, to: at + 6 }, sentence, "es")).toBe("García");
    expect(sentenceAt(text, text.indexOf("Nada"), "es")).toMatchObject({ text: "Nada más.", from: 26 });
  });

  test("a word means what it does where it was met", () => {
    const bench = "Yesterday I went to the park bench and sat down.";
    expect(meaningOf("banco", "Bank", bench, "bench")).toBe("bench");
    expect(meaningOf("ayer", "Past", bench, "Yesterday")).toBe("yesterday");
    expect(meaningOf("est", "East", "The man he saw is not here today.", "is")).toBe("is");
    // Its own translation is kept where the sentence bears it out.
    expect(meaningOf("lekte", "Played", "The children were playing outside.", "were")).toBe("played");
    expect(meaningOf("أمس", "Yesterday", "I went to the market yesterday.", "the")).toBe("yesterday");
    expect(meaningOf("部", "Department", "This movie is interesting.", undefined)).toBe("department");
    expect(meaningOf("español", "Spanish", "I speak Spanish well.", "Spanish")).toBe("Spanish");
  });

  test("the gap in an example is the word's, not part of another's", () => {
    expect(around("Las calles de la ciudad.", "la", "es")).toEqual(["Las calles de ", " ciudad."]);
    expect(around("Se levanta de madrugada.", "de madrugada", "es")).toEqual(["Se levanta ", "."]);
    expect(around("Nada.", "pan", "es")).toBeNull();
  });

  test("an answer may leave out accents and capitals, but not letters", () => {
    expect(sameWord(" Todavia", "todavía", "es")).toBe(true);
    expect(sameWord("todavi", "todavía", "es")).toBe(false);
    expect(sameWord("", "", "es")).toBe(false);
    expect(sameWord("か", "が", "ja")).toBe(false);
  });
});

describe("reading aloud", () => {
  test("a note is read without its marks, code, maths and addresses", () => {
    const note = "---\ntags: x\n---\n# El **mercado**\n\n- [ ] Compra [[Notas/Pan|pan]] y [queso](https://a.b).\n\n```py\nprint(1)\n```\n\n> [!note] Ojo\n> Vale $x^2$ dos euros. Sí.\n\n| a | b |\n|---|---|\n";
    expect(sentencesOf(proseOf(note), "es")).toEqual(["El mercado", "Compra pan y queso.", "Ojo Vale dos euros.", "Sí.", "a b"]);
  });

  test("the best voice there is reads it, never one of the robotic ones by choice", () => {
    const voice = (name: string, lang: string, voiceURI = name) => ({ name, lang, voiceURI, default: false, localService: true }) as SpeechSynthesisVoice;
    const voices = [voice("Eddy (Spanish)", "es-ES"), voice("Mónica", "es-ES"), voice("Marisol", "es_ES", "com.apple.voice.enhanced.es-ES.Marisol"), voice("Thomas", "fr-FR")];
    expect(voiceFor("es", voices)?.name).toBe("Marisol");
    expect(voiceFor("es", voices.slice(0, 2))?.name).toBe("Mónica");
    expect(voiceFor("de", voices)).toBeNull();
    expect(voiceFor("no", [voice("Nora", "nb-NO")])?.name).toBe("Nora");
    expect(voiceFor("zh", [voice("Sinji", "zh-HK"), voice("Meijia", "zh-TW"), voice("Tingting", "zh-CN")])?.name).toBe("Tingting");
  });
});

describe("Orchid's own voices", () => {
  /** The sounds played, each ended by calling its `end`. */
  let played: { text: string; end: () => void }[];
  beforeEach(() => {
    played = [];
    class Context {
      destination = {};
      close = async () => {};
      decodeAudioData = async (wav: ArrayBuffer) => new TextDecoder().decode(wav);
      createBufferSource() {
        const source = { buffer: "", onended: () => {}, connect() {}, start: () => played.push({ text: source.buffer, end: () => source.onended() }) };
        return source;
      }
    }
    vi.stubGlobal("AudioContext", Context);
  });
  afterEach(() => vi.unstubAllGlobals());
  const sound = vi.fn(async (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer);

  test("sentences follow one another, each fetched while the one before plays", async () => {
    const onend = vi.fn();
    sound.mockClear();
    play(["Uno.", "Dos.", "Tres."], sound, onend);
    await vi.waitFor(() => expect(played.map((p) => p.text)).toEqual(["Uno."]));
    expect(sound.mock.calls.flat()).toEqual(["Uno.", "Dos."]);
    played[0]!.end();
    await vi.waitFor(() => expect(played).toHaveLength(2));
    played[1]!.end();
    await vi.waitFor(() => expect(played).toHaveLength(3));
    expect(onend).not.toHaveBeenCalled();
    played[2]!.end();
    await vi.waitFor(() => expect(onend).toHaveBeenCalledExactlyOnceWith(undefined));
  });

  test("one that can't be said ends it with why; one stopped says no more", async () => {
    const onend = vi.fn();
    play(["Uno."], () => Promise.reject(new Error("offline")), onend);
    await vi.waitFor(() => expect(onend).toHaveBeenCalledExactlyOnceWith(new Error("offline")));
    play(["Uno.", "Dos."], sound, onend);
    await vi.waitFor(() => expect(played).toHaveLength(1));
    stopSpeaking();
    played[0]!.end();
    await new Promise((r) => setTimeout(r, 20));
    expect(played).toHaveLength(1);
    expect(onend).toHaveBeenCalledOnce();
  });
});

describe("corrections", () => {
  /** Each change as [wrong, insert, word]; taking them all must give the correction. */
  function changes(sentence: string, right: string, code: string, why: [string, string][] = []) {
    const fixes = differences(sentence, right, why, code);
    const taken = [...fixes].reverse().reduce((text, f) => text.slice(0, f.from) + f.insert + text.slice(f.to), sentence);
    expect(taken).toBe(right);
    for (const f of fixes) if (f.word) expect(right.slice(f.at, f.at + f.word.length)).toBe(f.word);
    return fixes.map((f) => [sentence.slice(f.from, f.to), f.insert, f.word]);
  }

  test("only the words that change are marked", () => {
    expect(changes("Compré una pan y el mercado es cerca.", "Compré un pan y el mercado está cerca.", "es")).toEqual([["una", "un", "un"], ["es", "está", "está"]]);
    expect(changes("Está bien.", "Está bien.", "es")).toEqual([]);
    expect(changes("友達に映画を見ました。", "友達と映画を見ました。", "ja")).toEqual([["に", "と", "と"]]);
  });

  test("a word missing shows with the one before it; one too many just goes", () => {
    expect(changes("Voy a visitar mi abuela.", "Voy a visitar a mi abuela.", "es")).toEqual([["", "a ", "visitar a"]]);
    expect(changes("Voy a.", "Voy a casa.", "es")).toEqual([["", " casa", "a casa"]]);
    expect(changes("Soy un profesor.", "Soy profesor.", "es")).toEqual([["un ", "", ""]]);
  });

  test("a word that moves is one change", () => {
    expect(changes("Gestern ich habe ein Buch gelesen.", "Gestern habe ich ein Buch gelesen.", "de")).toEqual([["ich habe", "habe ich", "habe ich"]]);
  });

  test("each change has its own reason, whatever order they came in", () => {
    const why: [string, string][] = [["es cerca", "place"], ["una pan", "gender"], ["visitar mi", "person"]];
    const fixes = differences("Una pan, una pan es cerca de visitar mi abuela.", "Una pan, un pan está cerca de visitar a mi abuela.", why, "es");
    expect(fixes.map((f) => f.why)).toEqual(["gender", "place", "person"]);
  });

  test("sentences already read go along unnumbered, and only then are they explained", () => {
    const line = (text: string, read = false) => ({ text, read });
    const some = askFor([line("Laura es médica.", true), line("Es muy simpático."), line("Vive aquí.", true), line("Tiene un perro.")], "Spanish", "English");
    expect(some).toContain("\n\n- Laura es médica.\n1: Es muy simpático.\n- Vive aquí.\n2: Tiene un perro.\n");
    expect(some).toContain("start with a dash");
    expect(askFor([line("Vive aquí.")], "Spanish", "English")).not.toContain("start with a dash");
  });
  test("an answer is read even when its reasons are nested oddly or cut off", () => {
    expect(readAnswer('{"n": 2, "right": "Hola.", "why": [["a", "b", "c", "d"]]}')).toEqual({ n: 2, right: "Hola.", why: [["a", "b"], ["c", "d"]] });
    expect(readAnswer('{"n": 1, "right": "Dice \\"hola\\".", "why": [["a", "b"]}')).toEqual({ n: 1, right: 'Dice "hola".', why: [["a", "b"]] });
    for (const line of ["", "```json", "Here you go:", '{"n": 1, "right": ""}', '{"right": "x"}']) expect(readAnswer(line)).toBeNull();
  });

  test("a reason survives a bracket the model missed", () => {
    expect(readAnswer('{"n": 2, "right": "Das ist ein schöner Tag.", "why": [["schöne", "Say \\"schöner\\"."]]')).toEqual({ n: 2, right: "Das ist ein schöner Tag.", why: [["schöne", 'Say "schöner".']] });
  });

  test("quotes, dashes and dots typed another way aren't mistakes", () => {
    expect(changes("Dice “hola”… El café — bien.", "Dice “hola”… El café — bien.", "es")).toEqual([]);
    expect(differences("Dice “hola”… El café — bien.", 'Dice "hola"... El café - bien.', [], "es")).toEqual([]);
    expect(differences("L’homme n’est là.", "L'homme n'est pas là.", [], "fr")).toMatchObject([{ insert: "pas ", sentence: "L’homme n’est pas là." }]);
  });

  test("two readings make one correction, without two answers to the same mistake", () => {
    const said = "Je vois mes voisine et je suis allé à le marché.";
    const first = differences(said, "Je vois mes voisines et je suis allé à le marché.", [["voisine", "plural"]], "fr");
    const second = differences(said, "Je vois ma voisine et je suis allé au marché.", [["mes", "singular"], ["à le", "contracted"]], "fr");
    expect(together(said, first, second, "fr")).toMatchObject([
      { insert: "voisines", why: "plural", sentence: "Je vois mes voisines et je suis allé au marché." },
      { insert: "au", why: "contracted", sentence: "Je vois mes voisines et je suis allé au marché." },
    ]);
    expect(together(said, first, [], "fr")).toEqual(first);
  });

  test("an example is kept as it reads", () => {
    expect(plainText("Compré **un pan**, _vi_ el `x` y [[Welcome|una pan]] en [casa](a.md) snake_case.")).toBe("Compré un pan, vi el x y una pan en casa snake_case.");
  });

  test("what's written in a note is its sentences, not its marks, code or tables", () => {
    const note = "---\ntags: x\n---\n# Ayer\n\n- [ ] Fui al mercado. Compré pan\n  con mi amiga.\n\n```py\nprint(1)\n```\n| a | b |\n$$\nx\n$$\n> El Sr. García llegó.\n2024\n";
    const found = writtenIn(note, "es");
    expect(found.map((p) => p.map((s) => s.text))).toEqual([["Ayer"], ["Fui al mercado.", "Compré pan   con mi amiga."], ["El Sr. García llegó."]]);
    for (const s of found.flat()) expect(note.slice(s.from, s.to).replace(/\n/g, " ")).toBe(s.text);
  });
});
