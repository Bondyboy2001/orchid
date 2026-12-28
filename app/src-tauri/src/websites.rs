//! Web Viewer helpers: live text for Copilot, and downloading images for
//! Orchid Clipper.

use std::collections::{HashMap, HashSet};
use std::pin::pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use orchid_api::CmdResult;
use orchid_sites::{USER_AGENT, file_stem, reachable};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};
use url::Url;

use crate::CoreResultExt as _;
use crate::shell::Shell;

#[derive(Serialize, Deserialize, Default, Debug, PartialEq, Eq)]
pub struct WebsiteText {
    pub url: String,
    pub title: String,
    pub text: String,
}

/// Read the rendered text of an open Web Viewer tab (for Copilot).
#[tauri::command]
pub async fn website_text<R: Runtime>(app: AppHandle<R>, path: String) -> CmdResult<WebsiteText> {
    if let Some(live) = app.try_state::<crate::live_webviews::LiveWebviews>()
        && let Some(page) = live.live_text(&app, &path).await
        && !page.text.trim().is_empty()
    {
        return Ok(page);
    }
    Ok(WebsiteText::default())
}

/// The largest image saved with a clip.
const MAX_BYTES: usize = 15 * 1024 * 1024;

fn download_client() -> &'static reqwest::Client {
    static PUBLIC: OnceLock<reqwest::Client> = OnceLock::new();
    PUBLIC.get_or_init(|| new_client(Duration::from_secs(4)))
}

/// A client that gives up on a server that sends nothing for `silence`.
fn new_client(silence: Duration) -> reqwest::Client {
    let ref_url = Url::parse("https://example.com").expect("static ref url");
    reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .tcp_nodelay(true)
        .pool_max_idle_per_host(16)
        .timeout(Duration::from_secs(30))
        .connect_timeout(silence)
        .read_timeout(silence)
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            if attempt.previous().len() > 10 || !reachable(attempt.url(), &ref_url) {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .expect("download client")
}

/// Waits for `step` of a download, giving up its `slot` if that takes a while:
/// perhaps it's dead, and the next one can go meanwhile.
async fn or_make_way<T, S>(step: impl Future<Output = T>, slot: &mut Option<S>) -> T {
    let mut step = pin!(step);
    if let Ok(done) = tokio::time::timeout(Duration::from_millis(500), &mut step).await {
        return done;
    }
    *slot = None;
    step.await
}

/// The type and bytes of the image at `url`. `slot` is its turn to download.
async fn fetch_image(
    client: &reqwest::Client,
    url: Url,
    slot: tokio::sync::OwnedSemaphorePermit,
) -> Option<(String, Vec<u8>)> {
    let raw = url.to_string();
    let mut slot = Some(slot);
    let answer = client.get(url).timeout(Duration::from_secs(10)).send();
    let mut resp = or_make_way(answer, &mut slot).await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ct = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut bytes = Vec::new();
    while let Some(more) = or_make_way(resp.chunk(), &mut slot).await.ok()? {
        bytes.extend_from_slice(&more);
        if bytes.len() > MAX_BYTES {
            return None;
        }
    }
    if bytes.is_empty() {
        return None;
    }
    let ct = image_content_type(&ct, &raw, &bytes)?;
    Some((ct, bytes))
}

/// The images at `urls` that could be had: each one's address, type and bytes.
async fn fetch_images(
    client: &reqwest::Client,
    urls: Vec<String>,
) -> Vec<(String, String, Vec<u8>)> {
    let slots = Arc::new(tokio::sync::Semaphore::new(6));
    let mut tasks = tokio::task::JoinSet::new();
    for raw in urls {
        let Ok(url) = Url::parse(&raw) else {
            continue;
        };
        if !reachable(&url, &url) {
            continue;
        }
        let client = client.clone();
        let slots = Arc::clone(&slots);
        tasks.spawn(async move {
            let slot = slots.acquire_owned().await.ok()?;
            let (ct, bytes) = fetch_image(&client, url, slot).await?;
            Some((raw, ct, bytes))
        });
    }
    let mut images = Vec::new();
    while let Some(done) = tasks.join_next().await {
        images.extend(done.ok().flatten());
    }
    images
}

/// Download clipped `http(s)://` and `data:image/...;base64,...` image URLs
/// into vault folder `folder`, returning `original_url -> vault_path`.
pub(crate) async fn clip_assets<R: Runtime>(
    app: AppHandle<R>,
    urls: Vec<String>,
    folder: String,
) -> CmdResult<HashMap<String, String>> {
    const MAX_DOWNLOADS: usize = 64;
    let mut seen = HashSet::new();
    // Embedded pictures cost no download, and left in, they'd swamp the note.
    let mut downloads = 0;
    let unique: Vec<String> = urls
        .into_iter()
        .filter(|u| seen.insert(u.clone()))
        .filter(|u| {
            downloads += usize::from(!u.starts_with("data:"));
            u.starts_with("data:") || downloads <= MAX_DOWNLOADS
        })
        .collect();
    if unique.is_empty() {
        return Ok(HashMap::new());
    }

    let mut resolved: Vec<(String, String, Vec<u8>)> = Vec::new();
    let mut remote: Vec<String> = Vec::new();
    for raw in unique {
        if let Some(rest) = raw.strip_prefix("data:")
            && let Some((meta, b64)) = rest.split_once(";base64,")
        {
            let ct = meta.trim().to_ascii_lowercase();
            if ct.starts_with("image/")
                && let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64.trim())
                && !bytes.is_empty()
                && bytes.len() <= MAX_BYTES
            {
                resolved.push((raw, ct, bytes));
            }
            continue;
        }
        if raw.starts_with("http://") || raw.starts_with("https://") {
            remote.push(raw);
        }
    }

    if !remote.is_empty() {
        resolved.extend(fetch_images(download_client(), remote).await);
    }

    if resolved.is_empty() {
        return Ok(HashMap::new());
    }

    crate::commands::blocking(move || {
        let shell = app.state::<Shell>();
        let mut out = HashMap::with_capacity(resolved.len());
        for (raw, ct, bytes) in resolved {
            let stem = if raw.starts_with("data:") {
                "figure".to_string()
            } else {
                Url::parse(&raw).map_or_else(|_| "image".to_string(), |u| image_stem(&u))
            };
            let ext = extension_for(&ct);
            if let Ok(vault_path) = place(&shell, &folder, &stem, ext, &bytes) {
                out.insert(raw, vault_path);
            }
        }
        Ok(out)
    })
    .await
}

/// The name to save the image at `url` under, without its extension: the last
/// part of its path, percent-decoded, because links to it are decoded when
/// they're looked up. Characters that would end a wikilink become `-`.
fn image_stem(url: &Url) -> String {
    let name = url
        .path_segments()
        .and_then(|mut s| s.next_back())
        .unwrap_or("image");
    let name = percent_encoding::percent_decode_str(name).decode_utf8_lossy();
    let base = name.rsplit_once('.').map_or(&*name, |(s, _)| s);
    file_stem(&base.replace(['[', ']', '#', '^'], "-"), url)
}

fn image_content_type(content_type: &str, url: &str, bytes: &[u8]) -> Option<String> {
    let ct = content_type.to_ascii_lowercase();
    if ct.starts_with("image/") {
        return Some(ct);
    }
    let path_is_svg = Url::parse(url)
        .ok()
        .map(|u| u.path().to_ascii_lowercase().ends_with(".svg"))
        .unwrap_or(false);
    if path_is_svg {
        let head = std::str::from_utf8(&bytes[..bytes.len().min(512)]).unwrap_or("");
        if head.contains("<svg") {
            return Some("image/svg+xml".to_string());
        }
    }
    None
}

fn extension_for(content_type: &str) -> &'static str {
    let kind = content_type.split(';').next().unwrap_or("").trim();
    match kind {
        "application/pdf" => "pdf",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/avif" => "avif",
        _ => "png",
    }
}

/// Write `bytes` as `<folder>/<stem>.<ext>`, numbered if that's taken.
fn place(shell: &Shell, folder: &str, stem: &str, ext: &str, bytes: &[u8]) -> CmdResult<String> {
    let dir = if folder.is_empty() {
        String::new()
    } else {
        format!("{folder}/")
    };
    shell
        .vault()?
        .create_numbered(&format!("{dir}{stem}.{ext}"), bytes)
        .into_cmd()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt as _;

    #[test]
    fn images_are_saved_under_their_decoded_names() {
        let stem = |url: &str| image_stem(&Url::parse(url).unwrap());
        assert_eq!(
            stem("https://e.com/a/250px-Diuris_%28labelled%29.jpg?x=1"),
            "250px-Diuris_(labelled)"
        );
        assert_eq!(stem("https://e.com/caf%C3%A9%20menu.png"), "café menu");
        // A decoded separator can't leave the folder, nor `#` or `]]` cut a wikilink short.
        assert_eq!(stem("https://e.com/..%2F..%2Fx.png"), "-..-x");
        assert_eq!(stem("https://e.com/a%23b%5D%5D.png"), "a-b--");
    }

    /// A picture's address on a server that sends `parts` of it, `gap` apart,
    /// and then says no more without hanging up.
    async fn picture(parts: usize, gap: Duration) -> Url {
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = server.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut to, _) = server.accept().await.unwrap();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 12\r\n\r\n";
            to.write_all(head.as_bytes()).await.unwrap();
            for _ in 0..parts {
                tokio::time::sleep(gap).await;
                to.write_all(b"x").await.unwrap();
            }
            std::future::pending::<()>().await;
        });
        Url::parse(&format!("http://127.0.0.1:{port}/a.png")).unwrap()
    }

    async fn slot() -> tokio::sync::OwnedSemaphorePermit {
        let slots = Arc::new(tokio::sync::Semaphore::new(1));
        slots.acquire_owned().await.unwrap()
    }

    #[tokio::test]
    async fn dead_pictures_dont_hold_up_the_rest() {
        // Some never answer (the system connects them), most stop midway.
        let dead = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = dead.local_addr().unwrap().port();
        let mut urls = Vec::new();
        for n in 0..6 {
            urls.push(format!("http://127.0.0.1:{port}/{n}.png"));
            for _ in 0..3 {
                urls.push(picture(3, Duration::ZERO).await.to_string());
            }
        }
        let good = picture(12, Duration::ZERO).await.to_string();
        urls.push(good.clone());
        let start = std::time::Instant::now();
        let got = fetch_images(&new_client(Duration::from_secs(3)), urls).await;
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, good);
        let took = start.elapsed();
        assert!(took < Duration::from_secs(7), "took {took:?}");
    }

    #[tokio::test]
    async fn a_picture_that_stops_coming_is_given_up_a_slow_one_isnt() {
        let client = new_client(Duration::from_secs(1));
        let slow = picture(12, Duration::from_millis(150)).await;
        let stuck = picture(3, Duration::from_millis(1)).await;
        let start = std::time::Instant::now();
        let (slow, stuck) = tokio::join!(fetch_image(&client, slow, slot().await), async {
            let got = fetch_image(&client, stuck, slot().await).await;
            (got, start.elapsed())
        });
        assert_eq!(slow, Some(("image/png".to_string(), vec![b'x'; 12])));
        assert_eq!(stuck.0, None);
        assert!(stuck.1 < Duration::from_secs(8), "took {:?}", stuck.1);
    }
}
