//! Notes to HTML for the reading view. The Markdown Orchid writes: tables,
//! task lists, footnotes, `$math$`, `[[wiki links]]`, frontmatter (left out).
//! Math is left as `<span class="math …">` for the UI to draw with Temml;
//! ```manim blocks become placeholders the UI fills from the render server.

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use pulldown_cmark::{CodeBlockKind, CowStr, Event, LinkType, Options, Parser, Tag, TagEnd, html};

pub fn to_html(text: &str) -> String {
    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_MATH
        | Options::ENABLE_GFM
        | Options::ENABLE_WIKILINKS
        | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
    let mut out = String::with_capacity(text.len() * 3 / 2);
    // Per open link: whether it's a wiki link (its end is ours to write).
    let mut links: Vec<bool> = Vec::new();
    let mut in_meta = false;
    // Inside a ```manim block: its code so far.
    let mut manim: Option<String> = None;
    // Inside `![[…]]`: its alt text is dropped (the tag is written whole).
    let mut in_embed = false;
    let events = Parser::new_ext(text, opts).filter_map(|ev| match ev {
        Event::Start(Tag::MetadataBlock(_)) => {
            in_meta = true;
            None
        }
        Event::End(TagEnd::MetadataBlock(_)) => {
            in_meta = false;
            None
        }
        _ if in_meta => None,
        Event::End(TagEnd::Image) if in_embed => {
            in_embed = false;
            None
        }
        _ if in_embed => None,
        Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(ref lang)))
            if lang.split_whitespace().next() == Some("manim") =>
        {
            manim = Some(String::new());
            None
        }
        Event::Text(t) if manim.is_some() => {
            manim.as_mut().unwrap().push_str(&t);
            None
        }
        Event::End(TagEnd::CodeBlock) if manim.is_some() => {
            let code = manim.take().unwrap();
            Some(Event::Html(CowStr::from(format!(
                "<div class=\"manim\" data-code=\"{}\"></div>\n",
                BASE64.encode(code)
            ))))
        }
        Event::Start(Tag::Link {
            link_type: LinkType::WikiLink { .. },
            dest_url,
            ..
        }) => {
            links.push(true);
            Some(Event::Html(CowStr::from(format!(
                "<a class=\"wikilink\" href=\"#\" data-target=\"{}\">",
                attr(&dest_url)
            ))))
        }
        Event::Start(Tag::Link { .. }) => {
            links.push(false);
            Some(ev)
        }
        Event::End(TagEnd::Link) => {
            if links.pop() == Some(true) {
                Some(Event::Html(CowStr::Borrowed("</a>")))
            } else {
                Some(ev)
            }
        }
        // `![[image.png]]`: the UI finds the file and shows it.
        Event::Start(Tag::Image {
            link_type: LinkType::WikiLink { .. },
            dest_url,
            ..
        }) => {
            in_embed = true;
            Some(Event::Html(CowStr::from(format!(
                "<img class=\"embed\" data-target=\"{}\" alt=\"\">",
                attr(&dest_url)
            ))))
        }
        _ => Some(ev),
    });
    html::push_html(&mut out, events);
    out
}

fn attr(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '"' => o.push_str("&quot;"),
            '&' => o.push_str("&amp;"),
            '<' => o.push_str("&lt;"),
            '>' => o.push_str("&gt;"),
            c => o.push(c),
        }
    }
    o
}

#[cfg(test)]
mod tests {
    use super::to_html;

    #[test]
    fn frontmatter_is_left_out() {
        let html = to_html("---\ntitle: x\n---\n# Hi\n");
        assert!(!html.contains("title"));
        assert!(html.contains("<h1>Hi</h1>"));
    }

    #[test]
    fn wiki_links_carry_their_target() {
        let html = to_html("See [[Other note|that]].");
        assert!(html.contains("class=\"wikilink\""), "{html}");
        assert!(html.contains("data-target=\"Other note\""), "{html}");
        assert!(html.contains(">that</a>"), "{html}");
    }

    #[test]
    fn math_is_left_for_the_ui() {
        let html = to_html("$x^2$ and $$y$$");
        assert!(html.contains("math-inline"), "{html}");
        assert!(html.contains("math-display"), "{html}");
    }

    #[test]
    fn manim_blocks_become_placeholders() {
        let html = to_html("```manim\nclass A(Scene): pass\n```\n");
        assert!(html.contains("class=\"manim\""), "{html}");
        assert!(!html.contains("<pre>"), "{html}");
    }
}
