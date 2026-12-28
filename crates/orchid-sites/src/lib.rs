//! Rich HTML-to-Markdown paste conversion and minimal helpers shared by
//! Orchid's native Web Viewer.

mod dom;
mod math;
mod md;
pub mod paste;

/// Safari user agent so web apps serve their full desktop experience.
pub const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

/// Whether fetching `url` for a page at `page` is allowed: blocks loopback,
/// private, link-local, and `.local`/`.localhost` hosts unless `page` itself
/// is on a private host.
pub fn reachable(url: &url::Url, page: &url::Url) -> bool {
    fn private(url: &url::Url) -> bool {
        match url.host() {
            Some(url::Host::Ipv4(ip)) => {
                ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified()
            }
            Some(url::Host::Ipv6(ip)) => {
                ip.is_loopback()
                    || ip.is_unspecified()
                    || ip.is_unique_local()
                    || ip.is_unicast_link_local()
            }
            Some(url::Host::Domain(name)) => {
                let name = name.to_ascii_lowercase();
                name == "localhost" || name.ends_with(".localhost") || name.ends_with(".local")
            }
            None => true,
        }
    }
    matches!(url.scheme(), "http" | "https") && (!private(url) || private(page))
}

/// Sanitize a filename stem (no extension) derived from a title or URL host.
pub fn file_stem(title: &str, url: &url::Url) -> String {
    let clean: String = title
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '-'
            } else {
                c
            }
        })
        .collect();
    let clean = clean.trim().trim_start_matches('.').trim();
    let clean = [" - ", " | ", " — ", " – "]
        .iter()
        .find_map(|sep| clean.split_once(sep).filter(|(a, b)| a.trim() == b.trim()))
        .map_or(clean, |(a, _)| a.trim());
    let stem = if clean.is_empty() {
        url.host_str().unwrap_or("Website")
    } else {
        clean
    };
    stem.chars()
        .take(120)
        .collect::<String>()
        .trim_end()
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reachable_blocks_private_hosts_unless_page_is_private() {
        let public = url::Url::parse("https://example.org/").unwrap();
        for private in [
            "http://localhost:7070/x",
            "http://127.0.0.1/",
            "http://10.0.0.2/",
            "http://192.168.1.1/",
            "http://169.254.169.254/",
            "http://[::1]/",
            "http://printer.local/",
        ] {
            assert!(
                !reachable(&url::Url::parse(private).unwrap(), &public),
                "{private}"
            );
        }
        assert!(reachable(
            &url::Url::parse("https://fonts.gstatic.com/a").unwrap(),
            &public
        ));
        let local = url::Url::parse("http://127.0.0.1:8000/").unwrap();
        assert!(reachable(
            &url::Url::parse("http://127.0.0.1:8000/app.js").unwrap(),
            &local
        ));
    }

    #[test]
    fn file_stem_falls_back_and_cleans() {
        let url = url::Url::parse("https://a.b/").unwrap();
        assert_eq!(file_stem("", &url), "a.b");
        assert_eq!(file_stem("  A/B: c? ", &url), "A-B- c-");
        assert_eq!(file_stem(".hidden", &url), "hidden");
        assert_eq!(file_stem("Rust Book - Rust Book", &url), "Rust Book");
        assert_eq!(file_stem("Intro - Rust Book", &url), "Intro - Rust Book");
        assert_eq!(file_stem(&"x".repeat(300), &url).len(), 120);
    }
}
