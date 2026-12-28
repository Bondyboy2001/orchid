//! What learning a language needs from outside the page: which language a text
//! is in, and translations, asked of a small helper that runs only while it's
//! being used: macOS's own translator (`language/translate.swift`), or on Linux
//! Firefox's, which reads aloud there too (`language/helper.py`).

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use orchid_api::{CmdError, CmdResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::oneshot;
use whatlang::{Detector, Lang};

#[cfg(target_os = "linux")]
#[path = "language_linux.rs"]
mod linux;
#[cfg(target_os = "linux")]
pub use linux::voices;

/// A pair of languages' kept words start afresh past this size (some 50,000).
const MOST_KEPT: u64 = 2 << 20;

/// The longest a translation is waited for (the first loads the language).
const PATIENCE: Duration = Duration::from_secs(30);

/// A text in the reader's language, a word's dictionary form, and what each
/// word of a sentence became.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct Translation {
    pub text: String,
    pub lemma: Option<String>,
    pub parts: Vec<TranslatedPart>,
}

/// The words of a translated sentence that came of the one at `from`..`to`
/// (UTF-16) in the sentence itself.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(export))]
pub struct TranslatedPart {
    pub from: u32,
    pub to: u32,
    pub text: String,
}

#[derive(Default, Serialize)]
struct Ask<'a> {
    id: u64,
    from: &'a str,
    to: &'a str,
    text: &'a str,
    within: Option<&'a str>,
    /// Linux: the folders of the models to translate with, or the voice to say
    /// `text` in.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    models: Vec<PathBuf>,
    #[serde(skip_serializing_if = "Option::is_none")]
    voice: Option<PathBuf>,
}

#[derive(Deserialize)]
struct Reply {
    id: u64,
    text: Option<String>,
    lemma: Option<String>,
    #[serde(default)]
    parts: Vec<TranslatedPart>,
    /// `text` said aloud: a WAV file, in base64.
    #[cfg(target_os = "linux")]
    sound: Option<String>,
    error: Option<String>,
}

type Waiting = Arc<Mutex<Option<HashMap<u64, oneshot::Sender<Reply>>>>>;

/// The helper while it runs. `waiting` turns to None once it has ended.
struct Helper {
    stdin: ChildStdin,
    waiting: Waiting,
}

pub struct Translator {
    #[cfg(target_os = "linux")]
    kit: linux::Kit,
    helper: tokio::sync::Mutex<Option<Helper>>,
    next: AtomicU64,
    kept: Mutex<HashMap<PathBuf, Kept>>,
}

/// The words translated before from one language to another, kept in a file (a
/// word, the sentence it was in, its translation and its dictionary form a
/// line), so each is asked for once, ever. The same word has another
/// dictionary form in another sentence: "la casa", but "se casa" is "casar".
struct Kept {
    file: PathBuf,
    /// By word and sentence.
    words: HashMap<(String, String), Translation>,
}

impl Kept {
    fn load(file: PathBuf) -> Self {
        if std::fs::metadata(&file).is_ok_and(|m| m.len() > MOST_KEPT) {
            let _ = std::fs::remove_file(&file);
        }
        let mut words = HashMap::new();
        for line in std::fs::read_to_string(&file).unwrap_or_default().lines() {
            // A line cut short, by a full disk say, is passed over, as are
            // those from before the sentence was kept.
            if let [word, within, text, lemma] = line.split('\t').collect::<Vec<_>>()[..] {
                let lemma = (!lemma.is_empty()).then(|| lemma.to_owned());
                let text = text.to_owned();
                let parts = Vec::new();
                let key = (word.to_owned(), within.to_owned());
                words.insert(key, Translation { text, lemma, parts });
            }
        }
        Self { file, words }
    }

    /// Losing one costs only asking again, so a failed write is let be.
    fn add(&mut self, word: &str, within: &str, found: &Translation) {
        let lemma = found.lemma.as_deref().unwrap_or("");
        if [word, within, &found.text, lemma]
            .iter()
            .any(|s| s.contains(['\t', '\n', '\r']))
        {
            return;
        }
        let line = format!("{word}\t{within}\t{}\t{lemma}\n", found.text);
        if let Some(folder) = self.file.parent() {
            let _ = std::fs::create_dir_all(folder);
        }
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file)
            .and_then(|mut file| file.write_all(line.as_bytes()));
        self.words
            .insert((word.to_owned(), within.to_owned()), found.clone());
    }
}

fn unavailable() -> CmdError {
    CmdError::CantRun(
        if cfg!(target_os = "linux") {
            "The translator stopped"
        } else {
            "Translation needs macOS 26 or later"
        }
        .into(),
    )
}

/// The helper, which the bundle (and Cargo's target folder) has beside Orchid.
#[cfg(not(target_os = "linux"))]
fn program() -> Option<Command> {
    let beside = std::env::current_exe()
        .ok()?
        .with_file_name("orchid-translate");
    beside.exists().then(|| Command::new(beside))
}

fn start(mut program: Command) -> CmdResult<Helper> {
    let mut child = program
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| unavailable())?;
    let (Some(stdin), Some(stdout)) = (child.stdin.take(), child.stdout.take()) else {
        return Err(unavailable());
    };
    let waiting: Waiting = Arc::new(Mutex::new(Some(HashMap::new())));
    let answered = Arc::clone(&waiting);
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(reply) = serde_json::from_str::<Reply>(&line) else {
                continue;
            };
            let asked = answered.lock().as_mut().and_then(|w| w.remove(&reply.id));
            if let Some(asked) = asked {
                let _ = asked.send(reply);
            }
        }
        // Ended: whoever still waits is told, by their senders going.
        answered.lock().take();
        let _ = child.wait().await;
    });
    Ok(Helper { stdin, waiting })
}

impl Translator {
    /// On Linux, what it needs is kept in `dir`, got with `uv` of the PATH
    /// `path` gives; macOS has it all.
    #[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
    pub fn new(dir: PathBuf, path: impl Fn() -> OsString + Send + Sync + 'static) -> Self {
        Self {
            #[cfg(target_os = "linux")]
            kit: linux::Kit::new(dir, path),
            helper: tokio::sync::Mutex::default(),
            next: AtomicU64::default(),
            kept: Mutex::default(),
        }
    }

    /// `word` of the sentence `within`, translated: from those kept in
    /// `folder` if it has been before.
    pub async fn word(
        &self,
        folder: &Path,
        from: &str,
        to: &str,
        word: &str,
        within: &str,
    ) -> CmdResult<Translation> {
        // The languages name a file.
        if [from, to].iter().any(|code| {
            code.is_empty() || !code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            return Err(CmdError::CantRun("No such language".into()));
        }
        let file = folder.join(format!("{from}-{to}.tsv"));
        let with = |look: &mut dyn FnMut(&mut Kept)| {
            let mut all = self.kept.lock();
            look(
                all.entry(file.clone())
                    .or_insert_with(|| Kept::load(file.clone())),
            );
        };
        // Linux's dictionary goes by the word alone.
        let met_in = if cfg!(target_os = "linux") {
            String::new()
        } else {
            // On one line, as the file has it.
            within.split_whitespace().collect::<Vec<_>>().join(" ")
        };
        let key = (word.to_owned(), met_in.clone());
        let mut found = None;
        with(&mut |kept| found = kept.words.get(&key).cloned());
        if let Some(found) = found {
            return Ok(found);
        }
        let found = self.translate(from, to, word, Some(within)).await?;
        with(&mut |kept| kept.add(word, &met_in, &found));
        Ok(found)
    }

    /// `text`, in language `from`, in language `to`. `within` is the sentence
    /// it's a word of, for its dictionary form. An empty `text` gets the
    /// languages loaded, for the first real one not to wait.
    pub async fn translate(
        &self,
        from: &str,
        to: &str,
        text: &str,
        within: Option<&str>,
    ) -> CmdResult<Translation> {
        let ask = Ask {
            from,
            to,
            text,
            within,
            #[cfg(target_os = "linux")]
            models: self.kit.models(from, to).await?,
            ..Ask::default()
        };
        let reply = self.ask(ask).await?;
        match (reply.text, reply.error.as_deref()) {
            (Some(text), None) => Ok(Translation { text, lemma: reply.lemma, parts: reply.parts }),
            (_, Some("notInstalled")) => Err(CmdError::CantRun(
                "Download this language in System Settings → General → Language & Region → Translation Languages".into(),
            )),
            (_, Some("unsupported")) => Err(CmdError::CantRun("macOS can't translate this language".into())),
            (_, error) => Err(CmdError::CantRun(error.unwrap_or("Couldn't translate").into())),
        }
    }

    /// `text`, in language `code`, said aloud: a WAV file.
    #[cfg(target_os = "linux")]
    pub async fn say(&self, code: &str, text: &str) -> CmdResult<Vec<u8>> {
        use base64::Engine;
        let ask = Ask {
            text,
            voice: Some(self.kit.voice(code).await?),
            ..Ask::default()
        };
        let reply = self.ask(ask).await?;
        reply
            .sound
            .and_then(|sound| base64::prelude::BASE64_STANDARD.decode(sound).ok())
            .ok_or_else(|| {
                CmdError::CantRun(reply.error.unwrap_or("Couldn't read it aloud".into()))
            })
    }

    /// Ask the helper, started if it isn't running, and wait for its answer.
    async fn ask(&self, mut ask: Ask<'_>) -> CmdResult<Reply> {
        ask.id = self.next.fetch_add(1, Ordering::Relaxed);
        let mut line = serde_json::to_vec(&ask).map_err(|e| CmdError::Internal(e.to_string()))?;
        line.push(b'\n');
        let reply = {
            let mut helper = self.helper.lock().await;
            // It ends by itself once quiet: started again by the next word.
            if helper.as_ref().is_none_or(|h| h.waiting.lock().is_none()) {
                #[cfg(target_os = "linux")]
                let program = self.kit.helper().await?;
                #[cfg(not(target_os = "linux"))]
                let program = program().ok_or_else(unavailable)?;
                *helper = Some(start(program)?);
            }
            let running = helper.as_mut().expect("just started");
            let (tell, reply) = oneshot::channel();
            if let Some(waiting) = running.waiting.lock().as_mut() {
                waiting.insert(ask.id, tell);
            }
            if running.stdin.write_all(&line).await.is_err() {
                *helper = None;
                return Err(unavailable());
            }
            reply
        };
        tokio::time::timeout(PATIENCE, reply)
            .await
            .map_err(|_| CmdError::CantRun("The translator didn't answer".into()))?
            .map_err(|_| unavailable())
    }
}

/// Two-letter code of each language the detector knows.
#[rustfmt::skip]
fn code(lang: Lang) -> &'static str {
    match lang.code() {
        "epo" => "eo", "eng" => "en", "rus" => "ru", "cmn" => "zh", "spa" => "es", "por" => "pt",
        "ita" => "it", "ben" => "bn", "fra" => "fr", "deu" => "de", "ukr" => "uk", "kat" => "ka",
        "ara" => "ar", "hin" => "hi", "jpn" => "ja", "heb" => "he", "yid" => "yi", "pol" => "pl",
        "amh" => "am", "jav" => "jv", "kor" => "ko", "nob" => "no", "dan" => "da", "swe" => "sv",
        "fin" => "fi", "tur" => "tr", "nld" => "nl", "hun" => "hu", "ces" => "cs", "ell" => "el",
        "bul" => "bg", "bel" => "be", "mar" => "mr", "kan" => "kn", "ron" => "ro", "slv" => "sl",
        "hrv" => "hr", "srp" => "sr", "mkd" => "mk", "lit" => "lt", "lav" => "lv", "est" => "et",
        "tam" => "ta", "vie" => "vi", "urd" => "ur", "tha" => "th", "guj" => "gu", "uzb" => "uz",
        "pan" => "pa", "aze" => "az", "ind" => "id", "tel" => "te", "pes" => "fa", "mal" => "ml",
        "ori" => "or", "mya" => "my", "nep" => "ne", "sin" => "si", "khm" => "km", "tuk" => "tk",
        "aka" => "ak", "zul" => "zu", "sna" => "sn", "afr" => "af", "lat" => "la", "slk" => "sk",
        "cat" => "ca", "tgl" => "tl", "hye" => "hy", "cym" => "cy", _ => "",
    }
}

/// Which of the languages `among` (two-letter codes) `text` is in, if any. A
/// short text is hard to place among 70 languages, so when it's in doubt it's
/// only told apart from English.
pub fn identify(text: &str, among: &[String]) -> Option<String> {
    let known = |lang: Lang| among.iter().find(|c| *c == code(lang)).cloned();
    let info = whatlang::detect(text)?;
    // A few words are too little to go on unless they're plain.
    let enough = info.is_reliable() || text.chars().count() >= 40;
    if let Some(found) = known(info.lang()).filter(|_| enough) {
        return Some(found);
    }
    if info.is_reliable() {
        return None;
    }
    let mut candidates: Vec<Lang> = Lang::all()
        .iter()
        .copied()
        .filter(|l| known(*l).is_some())
        .collect();
    if !candidates.contains(&Lang::Eng) {
        candidates.push(Lang::Eng);
    }
    let info = Detector::with_allowlist(candidates).detect(text)?;
    if info.is_reliable() {
        known(info.lang())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_word_is_kept_for_the_next_launch() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("translations/es-en.tsv");
        let mut kept = Kept::load(file.clone());
        let asleep = Translation {
            text: "asleep".into(),
            lemma: Some("dormido".into()),
            ..Translation::default()
        };
        let bread = Translation {
            text: "bread".into(),
            lemma: None,
            ..Translation::default()
        };
        let of = |lemma: &str| Translation {
            text: "house".into(),
            lemma: Some(lemma.into()),
            ..Translation::default()
        };
        kept.add("dormida", "Está dormida.", &asleep);
        kept.add("pan", "", &bread);
        kept.add("a\tb", "", &bread);
        kept.add("casa", "La casa es grande.", &of("casa"));
        kept.add("casa", "Ella se casa mañana.", &of("casar"));
        std::fs::OpenOptions::new()
            .append(true)
            .open(&file)
            .unwrap()
            .write_all(b"casa\thouse\tcasa\ncut sho")
            .unwrap();
        let words = Kept::load(file).words;
        let word = |word: &str, within: &str| &words[&(word.to_owned(), within.to_owned())];
        assert_eq!(words.len(), 4);
        assert_eq!(word("dormida", "Está dormida."), &asleep);
        assert_eq!(word("pan", ""), &bread);
        assert_eq!(word("casa", "La casa es grande."), &of("casa"));
        assert_eq!(word("casa", "Ella se casa mañana."), &of("casar"));
    }

    const SPANISH: &str = "Los sábados Lucía se levanta de madrugada y camina hasta el mercado.";

    fn among(codes: &[&str]) -> Vec<String> {
        codes.iter().map(|c| c.to_string()).collect()
    }

    #[test]
    fn a_text_is_placed_only_among_the_languages_being_learned() {
        assert_eq!(identify(SPANISH, &among(&["es"])).as_deref(), Some("es"));
        assert_eq!(
            identify(SPANISH, &among(&["fr", "es"])).as_deref(),
            Some("es")
        );
        assert_eq!(identify(SPANISH, &among(&["ja"])), None);
        let english =
            "The streets are still empty, but the sellers are already setting out the fruit.";
        assert_eq!(identify(english, &among(&["es", "fr", "de", "nl"])), None);
        assert_eq!(
            identify("猫はまだ寝ています。", &among(&["ja"])).as_deref(),
            Some("ja")
        );
        assert_eq!(identify("", &among(&["es"])), None);
        let german =
            "Der Hund schläft noch, aber die Katze ist schon lange wach und sitzt am Fenster.";
        assert_eq!(identify(german, &among(&["es", "fr"])), None);
    }

    #[test]
    fn every_language_the_detector_knows_has_a_code() {
        for lang in Lang::all() {
            assert_eq!(code(*lang).len(), 2, "{}", lang.code());
        }
    }
}
