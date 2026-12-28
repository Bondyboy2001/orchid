"""Orchid's translator and voices on Linux: a small program the app starts the
first time a word is looked up or read aloud. It reads requests on stdin and
answers on stdout, one JSON object a line, as `translate.swift` does on a Mac.
Everything it reads is on this computer already (`language_linux.rs` gets it).
It ends when Orchid closes its stdin, or after five quiet minutes.
"""

import base64
import importlib.util
import io
import itertools
import json
import re
import signal
import sys
import threading
import unicodedata
import wave
from html import escape, unescape
from pathlib import Path

QUIET_SECONDS = 300
# Written without spaces between words: theirs aren't told apart here.
UNSPACED = {"zh", "ja", "th"}
# Languages that join short words to the next with an apostrophe: `l'homme`.
ELIDES = {"fr", "it", "ca"}
# What the dictionaries call languages that go by another name here.
DICTIONARIES = {"no": "nb", "hr": "hbs", "sr": "hbs"}
MARK = re.compile(r'<a id="(\d+)">(.*?)</a>', re.DOTALL)

writing = threading.Lock()


def send(reply):
    with writing:
        print(json.dumps(reply), flush=True)


def native(package, module):
    """`module`, the compiled part of `package`, without the package's own
    `__init__`: bergamot's asks a server for its list of models."""
    folder = Path(importlib.util.find_spec(package).origin).parent
    file = next(folder.glob(f"{module}.*.so"))
    spec = importlib.util.spec_from_file_location(module, file)
    made = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(made)
    return made


class Translator:
    def __init__(self):
        self.engine = native("bergamot", "_bergamot")
        self.service = self.engine.Service(
            self.engine.ServiceConfig(numWorkers=1, logLevel="off")
        )
        self.models = {}

    def model(self, folder):
        if folder not in self.models:
            at = Path(folder)
            one = at / "vocab.spm"
            both = (
                [one, one]
                if one.exists()
                else [at / "srcvocab.spm", at / "trgvocab.spm"]
            )
            # JSON is YAML too, and quotes the paths. The numbers are Firefox's.
            config = {
                "models": [str(at / "model.bin")],
                "vocabs": [str(vocab) for vocab in both],
                "shortlist": [str(at / "lex.bin"), False],
                "beam-size": 1,
                "normalize": 1.0,
                "word-penalty": 0,
                "max-length-break": 128,
                "mini-batch-words": 1024,
                "workspace": 128,
                "max-length-factor": 2.0,
                "skip-cost": True,
                "cpu-threads": 0,
                "quiet": True,
                "quiet-translation": True,
                "gemm-precision": "int8shiftAlphaAll",
                "alignment": "soft",
            }
            self.models[folder] = self.service.modelFromConfig(json.dumps(config))
        return self.models[folder]

    def say(self, folders, text, html):
        """`text` through each model in turn: by way of English between two others."""
        for other in self.models.keys() - set(folders):
            del self.models[other]  # One language is read at a time.
        models = [self.model(folder) for folder in folders]
        options = self.engine.ResponseOptions(
            alignment=html, qualityScores=False, HTML=html
        )
        texts = self.engine.VectorString([text])
        if len(models) == 2:
            responses = self.service.pivot(*models, texts, options)
        else:
            responses = self.service.translate(models[0], texts, options)
        return responses[0].target.text

    def sentence(self, folders, text, language):
        """`text`, and what its words became: with each marked, the engine
        carries the marks over to the words that came of it. They cost it some
        spaces, so the text itself is from a time without."""
        said = self.say(folders, text, html=False)
        words = [] if language in UNSPACED else list(words_in(text, language))
        if not words:
            return said, []
        marked, at = [], 0
        for i, (start, end) in enumerate(words):
            marked += [
                escape(text[at:start]),
                f'<a id="{i}">{escape(text[start:end])}</a>',
            ]
            at = end
        marked.append(escape(text[at:]))
        pieces = {}
        for mark in MARK.finditer(self.say(folders, "".join(marked), html=True)):
            if piece := unescape(mark[2]).strip(' \t\n.,;:!?¡¿«»“”"()…'):
                pieces.setdefault(int(mark[1]), []).append(piece)
        # One in pieces is a construction ("at … o'clock"), not a meaning.
        parts = [
            {"from": utf16(text[:start]), "to": utf16(text[:end]), "text": pieces[i][0]}
            for i, (start, end) in enumerate(words)
            if len(pieces.get(i, [])) == 1
        ]
        return said, parts


def words_in(text, language):
    """Where the words of `text` are, cut as the app cuts them (`wordsIn`)."""

    def kind(at):
        if text[at] in "'’" and 0 < at < len(text) - 1:
            return text[at - 1].isalpha() and text[at + 1].isalpha()
        return unicodedata.category(text[at])[0] in "LMN"

    for inside, run in itertools.groupby(range(len(text)), kind):
        if not inside:
            continue
        run = list(run)
        start, end = run[0], run[-1] + 1
        if language in ELIDES and (joined := re.match(r"[^'’]+['’]", text[start:end])):
            yield start, start + joined.end()
            start += joined.end()
        yield start, end


def utf16(text):
    """How long JavaScript says `text` is."""
    return len(text.encode("utf-16-le")) // 2


def dictionary_form(word, language):
    from simplemma import lemmatize

    try:
        return lemmatize(word, lang=DICTIONARIES.get(language, language))
    except ValueError:  # A language it has no words of.
        return None


class Speaker:
    def __init__(self):
        self.path, self.voice = None, None
        self.one = threading.Lock()

    def answer(self, ask):
        try:
            with self.one:
                if ask["voice"] != self.path:
                    from piper_tts import PiperVoice

                    self.voice, self.path = PiperVoice.load(ask["voice"]), ask["voice"]
                sound = io.BytesIO()
                with wave.open(sound, "wb") as file:
                    self.voice.synthesize_wav(ask["text"], file)
            send(
                {"id": ask["id"], "sound": base64.b64encode(sound.getvalue()).decode()}
            )
        except Exception as error:
            send({"id": ask["id"], "error": str(error)})


def main():
    translator, speaker = None, Speaker()
    signal.alarm(QUIET_SECONDS)
    for line in sys.stdin:
        signal.alarm(QUIET_SECONDS)  # Ends the program, unless another comes.
        ask = json.loads(line)
        if "voice" in ask:
            # A sentence takes a while to say: words are still translated.
            threading.Thread(target=speaker.answer, args=(ask,), daemon=True).start()
            continue
        reply = {"id": ask["id"]}
        try:
            translator = translator or Translator()
            models, text, language = ask["models"], ask["text"], ask["from"]
            if not text:
                translator.say(models, "a", html=False)
                dictionary_form("a", language)
                reply["text"] = ""
            elif ask["within"] is not None:
                reply["text"] = translator.say(models, text, html=False)
                reply["lemma"] = dictionary_form(text, language)
            else:
                reply["text"], reply["parts"] = translator.sentence(
                    models, text, language
                )
        except Exception as error:
            reply["error"] = str(error)
        send(reply)


main()
