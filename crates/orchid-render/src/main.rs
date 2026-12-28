//! orchid-render: compiles what Orchid on a phone can't, with the desktop
//! app's own compilers (TeX started ahead, Typst in-process, Manim's scene
//! cache), and answers in the shape the desktop previews already use.
//!
//! ```text
//! orchid-render [--bind 0.0.0.0:7878]
//! ```
//! Every request needs `Authorization: Bearer <token>`. The token is
//! `$ORCHID_RENDER_TOKEN`, or one made at first start and kept in
//! `<cache>/token`; it's printed at start, for the phone's Settings.
//!
//! - `POST /v1/latex` `{ "path": "notes/a.tex", "text": "…", "have": [] }`
//! - `POST /v1/typst` the same, for `.typ`
//! - `POST /v1/manim` `{ "code": "class A(Scene): …" }`
//!   → `{ "scenes": [{ "mime": "video/mp4", "data": "<base64>" }] }`
//! - `GET /health`

use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use axum::extract::{DefaultBodyLimit, State};
use axum::http::header::{CONTENT_TYPE, HeaderName};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use orchid_run::run::Runs;
use orchid_run::scenes::Scenes;
use orchid_typeset::Typesetter;
use orchid_typeset::latex::{Latex, is_latex};
use serde::{Deserialize, Serialize};

struct Server {
    token: String,
    /// `<cache>/docs`: each phone file compiles at its vault path here.
    docs: PathBuf,
    runs: Runs,
    latex: Latex,
    typst: Typesetter,
    scenes: Scenes,
}

type Shared = Arc<Server>;
type Failure = (StatusCode, String);
type Answer<T> = Result<Json<T>, Failure>;

#[derive(Deserialize)]
struct Doc {
    /// The file's path in the vault, so compiles of one file reuse its
    /// started TeX and its `.aux`.
    path: String,
    text: String,
    /// The page keys the phone has: no PDF comes back if they're unchanged.
    #[serde(default)]
    have: Vec<String>,
}

#[derive(Deserialize)]
struct Block {
    code: String,
}

#[derive(Serialize)]
struct Media {
    mime: String,
    data: String,
}

#[derive(Serialize)]
struct Rendered {
    scenes: Vec<Media>,
}

#[tokio::main]
async fn main() {
    let bind: SocketAddr = arg("--bind")
        .unwrap_or_else(|| "0.0.0.0:7878".into())
        .parse()
        .expect("--bind takes an address such as 0.0.0.0:7878");
    let cache = cache_dir();
    std::fs::create_dir_all(&cache).expect("can't make the cache folder");
    let token = token(&cache);
    let server = Arc::new(Server {
        token: token.clone(),
        docs: cache.join("docs"),
        // PATH from the login shell, so MacTeX and Manim are found as in a terminal.
        runs: Runs::new(&cache, None),
        latex: Latex::new(cache.join("latex")),
        typst: Typesetter::new(cache.join("typst")),
        scenes: Scenes::new(cache.join("scenes")),
    });
    {
        // Fonts and the login shell's PATH now, so the first compile needn't.
        let s = server.clone();
        tokio::task::spawn_blocking(move || {
            s.typst.prepare();
            let _ = s.runs.search_path();
        });
    }
    let app = Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/v1/latex", post(latex))
        .route("/v1/typst", post(typst))
        .route("/v1/manim", post(manim))
        .layer(DefaultBodyLimit::max(16 << 20))
        .with_state(server);
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .unwrap_or_else(|e| panic!("can't listen on {bind}: {e}"));
    println!("orchid-render on http://{bind}");
    println!("token: {token}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await
        .expect("server failed");
}

fn authorized(s: &Server, headers: &HeaderMap) -> Result<(), Failure> {
    let given = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("");
    if constant_eq(given.as_bytes(), s.token.as_bytes()) {
        Ok(())
    } else {
        Err((StatusCode::UNAUTHORIZED, "bad token".into()))
    }
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn is_typst(file: &Path) -> bool {
    file.extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("typ"))
}

/// Where a phone file compiles: its vault path under `docs`, refused if it
/// would leave it.
fn doc_file(docs: &Path, path: &str, is_kind: fn(&Path) -> bool) -> Result<PathBuf, Failure> {
    let rel = Path::new(path);
    let ok = !path.is_empty()
        && rel.components().all(|c| matches!(c, Component::Normal(_)))
        && is_kind(rel);
    if !ok {
        return Err((StatusCode::BAD_REQUEST, format!("bad path {path:?}")));
    }
    let file = docs.join(rel);
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(internal)?;
    }
    Ok(file)
}

fn internal(e: impl std::fmt::Display) -> Failure {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}

type BinaryAnswer = Result<([(HeaderName, &'static str); 1], Vec<u8>), Failure>;

async fn latex(State(s): State<Shared>, headers: HeaderMap, Json(doc): Json<Doc>) -> BinaryAnswer {
    authorized(&s, &headers)?;
    let file = doc_file(&s.docs, &doc.path, is_latex)?;
    let out = tokio::task::spawn_blocking(move || {
        let path = s.runs.search_path().clone();
        s.latex.typeset(&file, doc.text, &doc.have, &path)
    })
    .await
    .map_err(internal)?
    .map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e))?;
    Ok((
        [(CONTENT_TYPE, "application/octet-stream")],
        out.into_binary(),
    ))
}

async fn typst(State(s): State<Shared>, headers: HeaderMap, Json(doc): Json<Doc>) -> BinaryAnswer {
    authorized(&s, &headers)?;
    let file = doc_file(&s.docs, &doc.path, is_typst)?;
    let out = tokio::task::spawn_blocking(move || s.typst.typeset(&file, doc.text, &doc.have))
        .await
        .map_err(internal)?
        .map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, e))?;
    Ok((
        [(CONTENT_TYPE, "application/octet-stream")],
        out.into_binary(),
    ))
}

async fn manim(
    State(s): State<Shared>,
    headers: HeaderMap,
    Json(block): Json<Block>,
) -> Answer<Rendered> {
    authorized(&s, &headers)?;
    tokio::task::spawn_blocking(move || {
        let folder = s.docs.clone();
        std::fs::create_dir_all(&folder).map_err(internal)?;
        let scenes = s
            .scenes
            .render(&s.runs, &folder, &block.code)
            .map_err(|e| (StatusCode::UNPROCESSABLE_ENTITY, format!("{e:?}")))?;
        let scenes = scenes
            .into_iter()
            .map(|sc| {
                let bytes = std::fs::read(&sc.path).map_err(internal)?;
                Ok(Media {
                    mime: sc.mime,
                    data: BASE64.encode(bytes),
                })
            })
            .collect::<Result<Vec<_>, Failure>>()?;
        Ok(Json(Rendered { scenes }))
    })
    .await
    .map_err(internal)?
}

fn arg(name: &str) -> Option<String> {
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == name {
            return args.next();
        }
        if let Some(v) = a.strip_prefix(&format!("{name}=")) {
            return Some(v.to_string());
        }
    }
    None
}

fn cache_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("ORCHID_RENDER_CACHE") {
        return dir.into();
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| ".".into());
    if cfg!(target_os = "macos") {
        home.join("Library/Caches/orchid-render")
    } else {
        home.join(".cache/orchid-render")
    }
}

fn token(cache: &Path) -> String {
    if let Ok(t) = std::env::var("ORCHID_RENDER_TOKEN")
        && !t.is_empty()
    {
        return t;
    }
    let file = cache.join("token");
    if let Ok(t) = std::fs::read_to_string(&file)
        && !t.trim().is_empty()
    {
        return t.trim().to_string();
    }
    let t: String = (0..32).map(|_| fastrand::alphanumeric()).collect();
    std::fs::write(&file, &t).expect("can't save the token");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600));
    }
    t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_compare() {
        assert!(constant_eq(b"abc", b"abc"));
        assert!(!constant_eq(b"abc", b"abd"));
        assert!(!constant_eq(b"ab", b"abc"));
    }

    #[test]
    fn files_stay_in_docs() {
        let docs = std::env::temp_dir().join(format!("orchid-render-test-{}", std::process::id()));
        for good in ["a.tex", "Notes/a.LTX"] {
            assert_eq!(doc_file(&docs, good, is_latex).unwrap(), docs.join(good));
        }
        assert!(doc_file(&docs, "a.typ", is_typst).is_ok());
        for bad in [
            "",
            "../a.tex",
            "a/../../b.tex",
            "/etc/a.tex",
            "a.typ",
            "tex",
        ] {
            assert!(doc_file(&docs, bad, is_latex).is_err(), "{bad:?}");
        }
        std::fs::remove_dir_all(docs).unwrap();
    }
}
