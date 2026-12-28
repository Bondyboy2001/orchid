//! Linux: what translates and reads aloud, as macOS does itself. Firefox's
//! translator, its small models (some 20 MB a language) and Piper's voices
//! (60 MB each) are fetched the first time a language needs them, and kept in
//! the app's data; from then on nothing leaves the computer.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use orchid_api::{CmdError, CmdResult};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::process::Command;
use tokio::sync::Mutex;

/// What answers (`language.rs` says what it's asked).
const HELPER: &str = include_str!("../language/helper.py");
/// The newest Python `bergamot`, the translator, is built for.
const PYTHON: &str = "3.10";
const PACKAGES: &[&str] = &["bergamot==0.4.5", "piper-tts==1.9.2", "simplemma==2.0.0"];

const MODELS: &str = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records";
const MODEL_FILES: &str = "https://firefox-settings-attachments.cdn.mozilla.net/";
const VOICE_FILES: &str =
    "https://huggingface.co/rhasspy/piper-voices/resolve/6f75de497640247e030d7607ac2a5fe335b6f8e9";

/// The voice for each language: where it's from, and its name. (Japanese and
/// Thai ones need more than Piper itself.)
#[rustfmt::skip]
const VOICES: &[(&str, &str, &str)] = &[
    ("es", "es_ES", "davefx"),
    ("fr", "fr_FR", "siwis"),
    ("de", "de_DE", "thorsten"),
    ("it", "it_IT", "paola"),
    ("pt", "pt_BR", "faber"),
    ("ko", "ko_KR", "kss"),
    ("zh", "zh_CN", "huayan"),
    ("ru", "ru_RU", "irina"),
    ("nl", "nl_NL", "pim"),
    ("pl", "pl_PL", "gosia"),
    ("tr", "tr_TR", "dfki"),
    ("uk", "uk_UA", "lada"),
    ("ar", "ar_JO", "kareem"),
    ("hi", "hi_IN", "priyamvada"),
    ("id", "id_ID", "news_tts"),
    ("vi", "vi_VN", "vais1000"),
    ("sv", "sv_SE", "nst"),
    ("da", "da_DK", "talesyntese"),
    ("no", "no_NO", "talesyntese"),
    ("fi", "fi_FI", "harri"),
    ("el", "el_GR", "rapunzelina"),
    ("cs", "cs_CZ", "jirka"),
    ("hu", "hu_HU", "anna"),
    ("ro", "ro_RO", "mihai"),
    ("he", "he_IL", "saspeech"),
    ("bg", "bg_BG", "dimitar"),
    ("ca", "ca_ES", "upc_ona"),
    ("sr", "sr_RS", "serbski_institut"),
    ("sk", "sk_SK", "lili"),
    ("sl", "sl_SI", "artur"),
    ("lt", "lt_LT", "reginute1"),
    ("lv", "lv_LV", "aivars"),
    ("et", "et_EE", "news"),
    ("fa", "fa_IR", "amir"),
    ("ur", "ur_PK", "fasih"),
    ("bn", "bn_BD", "google"),
    ("ta", "ta_IN", "google"),
    ("cy", "cy_GB", "gwryw_gogleddol"),
    ("af", "af_ZA", "google"),
    ("en", "en_US", "hfc_female"),
];

/// The languages there's a voice for.
pub fn voices() -> Vec<&'static str> {
    VOICES.iter().map(|(code, ..)| *code).collect()
}

/// Where it's all kept, and what gets it.
pub struct Kit {
    dir: PathBuf,
    /// The PATH, for `uv`.
    path: Box<dyn Fn() -> OsString + Send + Sync>,
    // One of each is fetched at a time: another that wants it waits.
    python: Mutex<()>,
    models: Mutex<()>,
    voices: Mutex<()>,
}

/// A model's file, in Firefox's list of them.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    /// "model", "lex" (its shortlist of words), "vocab", or "srcvocab" and "trgvocab".
    file_type: String,
    version: String,
    #[serde(default, rename = "filter_expression")]
    only_for: String,
    attachment: Attachment,
}

#[derive(Deserialize)]
struct Attachment {
    location: String,
    hash: String,
}

impl Kit {
    pub fn new(dir: PathBuf, path: impl Fn() -> OsString + Send + Sync + 'static) -> Self {
        Self {
            dir,
            path: Box::new(path),
            python: Mutex::default(),
            models: Mutex::default(),
            voices: Mutex::default(),
        }
    }

    /// The helper, to be started.
    pub async fn helper(&self) -> CmdResult<Command> {
        let _one = self.python.lock().await;
        let python =
            orchid_run::python_env(&self.dir.join("python"), PYTHON, PACKAGES, &(self.path)())
                .await
                .map_err(|why| {
                    CmdError::CantRun(format!("Couldn't install the translator: {why}"))
                })?;
        let mut helper = Command::new(python);
        helper.args(["-I", "-c", HELPER]);
        Ok(helper)
    }

    /// The folders of the models from one language to another: one, or two
    /// between languages that go by way of English.
    pub async fn models(&self, from: &str, to: &str) -> CmdResult<Vec<PathBuf>> {
        let _one = self.models.lock().await;
        let mut folders = Vec::new();
        for (from, to) in steps(from, to) {
            let folder = self.dir.join("models").join(format!("{from}-{to}"));
            if !exists(&folder).await {
                get_model(from, to, &folder).await?;
            }
            folders.push(folder);
        }
        Ok(folders)
    }

    /// The voice for `code`.
    pub async fn voice(&self, code: &str) -> CmdResult<PathBuf> {
        let &(_, place, name) = VOICES
            .iter()
            .find(|(known, ..)| *known == code)
            .ok_or_else(|| CmdError::CantRun("There's no voice for this language".into()))?;
        let _one = self.voices.lock().await;
        let folder = self.dir.join("voices").join(code);
        if !exists(&folder).await {
            let language = place.split('_').next().unwrap_or(place);
            let url = format!(
                "{VOICE_FILES}/{language}/{place}/{name}/medium/{place}-{name}-medium.onnx"
            );
            let about = format!("{url}.json");
            let (voice, about) = tokio::try_join!(fetch(&url), fetch(&about))?;
            keep(
                &folder,
                vec![
                    ("voice.onnx".into(), voice),
                    ("voice.onnx.json".into(), about),
                ],
            )
            .await?;
        }
        Ok(folder.join("voice.onnx"))
    }
}

/// Every model is to or from English.
fn steps<'a>(from: &'a str, to: &'a str) -> Vec<(&'a str, &'a str)> {
    match (model_code(from), model_code(to)) {
        (from, "en") => vec![(from, "en")],
        ("en", to) => vec![("en", to)],
        (from, to) => vec![(from, "en"), ("en", to)],
    }
}

/// What the models call a language that goes by another name here.
fn model_code(code: &str) -> &str {
    match code {
        "no" => "nb",
        "zh" => "zh-Hans",
        _ => code,
    }
}

async fn exists(path: &Path) -> bool {
    tokio::fs::try_exists(path).await.unwrap_or(false)
}

async fn get_model(from: &str, to: &str, folder: &Path) -> CmdResult<()> {
    #[derive(Deserialize)]
    struct List {
        data: Vec<Record>,
    }
    let list = fetch(&format!(
        "{MODELS}?sourceLanguage={from}&targetLanguage={to}"
    ))
    .await?;
    let list: List =
        serde_json::from_slice(&list).map_err(|e| CmdError::Internal(e.to_string()))?;
    let newest = newest(list.data);
    if newest.is_empty() {
        return Err(CmdError::CantRun(
            "This language can't be translated".into(),
        ));
    }
    let mut getting = tokio::task::JoinSet::new();
    for record in newest {
        getting.spawn(get_part(record));
    }
    let mut files = Vec::new();
    while let Some(got) = getting.join_next().await {
        files.push(got.map_err(|e| CmdError::Internal(e.to_string()))??);
    }
    keep(folder, files).await
}

/// The files of the newest model that's for everyone, not phones or tests.
fn newest(records: Vec<Record>) -> Vec<Record> {
    let number =
        |r: &Record| -> Vec<u32> { r.version.split('.').map_while(|n| n.parse().ok()).collect() };
    let mut records: Vec<Record> = records
        .into_iter()
        .filter(|r| matches!(&*r.only_for, "" | "env.appinfo.OS != 'Android'"))
        .collect();
    let last = records.iter().map(number).max();
    records.retain(|r| Some(number(r)) == last);
    records
}

/// One of a model's files, checked and unpacked, and what it's called.
async fn get_part(record: Record) -> CmdResult<(String, Vec<u8>)> {
    let Record {
        file_type,
        attachment,
        ..
    } = record;
    let packed = fetch(&format!("{MODEL_FILES}{}", attachment.location)).await?;
    crate::commands::blocking(move || {
        let hash: String = Sha256::digest(&packed)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if hash != attachment.hash {
            return Err(CmdError::Io("The translator's download was damaged".into()));
        }
        let ending = if file_type.ends_with("vocab") {
            "spm"
        } else {
            "bin"
        };
        let file = zstd::decode_all(&packed[..]).map_err(|e| CmdError::Io(e.to_string()))?;
        Ok((format!("{file_type}.{ending}"), file))
    })
    .await
}

async fn fetch(url: &str) -> CmdResult<Vec<u8>> {
    let get = async {
        let client = reqwest::Client::builder()
            .user_agent("Orchid")
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .build()?;
        let response = client.get(url).send().await?.error_for_status()?;
        response.bytes().await
    };
    match get.await {
        Ok(bytes) => Ok(bytes.into()),
        Err(e) => Err(CmdError::Io(format!(
            "Couldn't download the language: {}",
            e.without_url()
        ))),
    }
}

/// Write `files` as `folder`, which is there only once they all are.
async fn keep(folder: &Path, files: Vec<(String, Vec<u8>)>) -> CmdResult<()> {
    let folder = folder.to_path_buf();
    crate::commands::blocking(move || {
        let write = || {
            let new = folder.with_extension("new");
            if new.exists() {
                std::fs::remove_dir_all(&new)?;
            }
            std::fs::create_dir_all(&new)?;
            for (name, bytes) in &files {
                std::fs::write(new.join(name), bytes)?;
            }
            std::fs::rename(&new, &folder)
        };
        write().map_err(|e: std::io::Error| CmdError::Io(e.to_string()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn languages_other_than_english_go_by_way_of_it() {
        assert_eq!(steps("es", "en"), [("es", "en")]);
        assert_eq!(steps("en", "no"), [("en", "nb")]);
        assert_eq!(steps("zh", "fr"), [("zh-Hans", "en"), ("en", "fr")]);
    }

    #[test]
    fn the_newest_model_for_everyone_is_used() {
        let record = |kind: &str, version: &str, only_for: &str| Record {
            file_type: kind.into(),
            version: version.into(),
            only_for: only_for.into(),
            attachment: Attachment {
                location: String::new(),
                hash: String::new(),
            },
        };
        let found = newest(vec![
            record("model", "3.9", ""),
            record("model", "3.10", "env.appinfo.OS != 'Android'"),
            record("lex", "3.10", ""),
            record("model", "3.11", "env.appinfo.OS == 'Android'"),
            record(
                "model",
                "4.0a1",
                "env.channel == 'default' || env.channel == 'nightly'",
            ),
        ]);
        let found: Vec<_> = found.iter().map(|r| (&*r.file_type, &*r.version)).collect();
        assert_eq!(found, [("model", "3.10"), ("lex", "3.10")]);
    }

    /// Fetches some 90 MB, and the helper's packages: run by hand, after a
    /// change to `helper.py` or a package.
    #[tokio::test]
    #[ignore = "downloads"]
    async fn spanish_is_translated_and_read_aloud() {
        let dir = tempfile::tempdir().unwrap();
        let path = || std::env::var_os("PATH").unwrap();
        let translator = crate::language::Translator::new(dir.path().join("language"), path);
        let sentence = "😀 Me siento en el banco del parque.";
        let whole = translator
            .translate("es", "en", sentence, None)
            .await
            .unwrap();
        assert!(whole.text.contains("bench"), "{}", whole.text);
        let units: Vec<u16> = sentence.encode_utf16().collect();
        let part = |of: &str| {
            let found = whole
                .parts
                .iter()
                .find(|p| String::from_utf16_lossy(&units[p.from as usize..p.to as usize]) == of);
            found.map(|p| p.text.as_str())
        };
        assert_eq!(
            (part("banco"), part("parque")),
            (Some("bench"), Some("park"))
        );
        let word = translator
            .translate("es", "en", "caminábamos", Some(""))
            .await
            .unwrap();
        assert_eq!(word.lemma.as_deref(), Some("caminar"));
        let said = translator.say("es", "El parque.").await.unwrap();
        assert!(said.starts_with(b"RIFF") && said.len() > 10_000);
        // Nor is there a model for every language.
        assert!(
            translator
                .translate("eo", "en", "hundo", None)
                .await
                .is_err()
        );
    }
}
