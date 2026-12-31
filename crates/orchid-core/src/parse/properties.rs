//! What the index reads from a note's YAML frontmatter.

/// `(aliases, tags)` from YAML frontmatter: `aliases`/`alias` as a list or
/// one string, `tags`/`tag` as a list or a string split at commas and
/// spaces, `#` stripped. Broken YAML never stops a note being indexed.
pub(crate) fn extract(yaml: &str) -> (Vec<String>, Vec<String>) {
    if yaml.trim().is_empty()
        || (!yaml.contains("alias") && !yaml.contains("tag") && !yaml.contains('\\'))
    {
        return (Vec::new(), Vec::new());
    }
    // `link: [text](path)` isn't YAML, and would take the tags down with it.
    let kept: String;
    let yaml = if yaml.contains("](") {
        kept = yaml
            .split_inclusive('\n')
            .filter(|line| !line.contains("]("))
            .collect();
        &kept
    } else {
        yaml
    };
    let Ok(map) = serde_yaml_ng::from_str::<serde_yaml_ng::Mapping>(yaml) else {
        return (Vec::new(), Vec::new());
    };
    let mut aliases = Vec::new();
    let mut tags = Vec::new();

    for (k, v) in map {
        let Some(key) = k.as_str() else { continue };
        let key = key.trim();
        if key.is_empty() {
            continue;
        }
        match key {
            "aliases" | "alias" if aliases.is_empty() || key == "aliases" => {
                aliases = yaml_list(&v, false);
            }
            "tags" | "tag" if tags.is_empty() || key == "tags" => {
                tags = yaml_list(&v, true)
                    .into_iter()
                    .map(|t| t.trim_start_matches('#').to_string())
                    .filter(|t| !t.is_empty())
                    .collect();
            }
            _ => {}
        }
    }
    (aliases, tags)
}

fn yaml_scalar(v: &serde_yaml_ng::Value) -> Option<String> {
    match v {
        serde_yaml_ng::Value::String(s) => {
            Some(s.trim()).filter(|s| !s.is_empty()).map(String::from)
        }
        serde_yaml_ng::Value::Bool(b) => Some(b.to_string()),
        serde_yaml_ng::Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn yaml_list(v: &serde_yaml_ng::Value, split_string: bool) -> Vec<String> {
    match v {
        serde_yaml_ng::Value::String(s) if split_string => s
            .split([',', ' '])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect(),
        serde_yaml_ng::Value::String(_) => yaml_scalar(v).into_iter().collect(),
        serde_yaml_ng::Value::Sequence(items) => items.iter().filter_map(yaml_scalar).collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_or_empty_yaml_has_no_aliases_or_tags() {
        let none = (Vec::<String>::new(), Vec::<String>::new());
        assert_eq!(extract(""), none);
        assert_eq!(extract("tags: [unclosed"), none);
    }

    #[test]
    fn aliases_and_tags_shapes() {
        let (aliases, tags) = extract("aliases: [One, Two]\ntags: '#a, b c'");
        assert_eq!(aliases, vec!["One", "Two"]);
        assert_eq!(tags, vec!["a", "b", "c"]);
        let (aliases, tags) = extract("alias: Solo\ntag: [x, 2024]");
        assert_eq!(aliases, vec!["Solo"]);
        assert_eq!(tags, vec!["x", "2024"]);
        let (_, tags) = extract("link: [a.pdf](.pdf/a.pdf)\ntags: [x]");
        assert_eq!(tags, vec!["x"]);
    }
}
