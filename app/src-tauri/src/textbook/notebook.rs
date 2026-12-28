fn prompt<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    let (id, rest) = line
        .trim_start()
        .strip_prefix(prefix)?
        .trim_start()
        .strip_prefix('[')?
        .split_once("]:")?;
    id.parse::<usize>().ok()?;
    Some(rest.trim_start())
}

pub(super) fn is_python_session(lines: &[impl AsRef<str>]) -> bool {
    let mut inputs = 0;
    let mut python = false;
    for line in lines {
        if let Some(code) = prompt(line.as_ref(), "In") {
            inputs += 1;
            python |= code.starts_with("import ")
                || code.starts_with("from ") && code.contains(" import ")
                || code.contains("np.array(");
        }
    }
    python && inputs >= 2
}

fn assignment(s: &str) -> bool {
    let Some((lhs, rhs)) = s.split_once('=') else {
        return false;
    };
    let name = lhs.split('[').next().unwrap_or("").trim();
    !rhs.starts_with('=')
        && !rhs.contains(": #")
        && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ' ' | ','))
}

pub(super) fn language(
    body: &str,
    session: bool,
    lines: &[impl AsRef<str>],
    start: usize,
    end: usize,
) -> Option<&'static str> {
    let s = body.trim();
    let first = s.lines().next()?;
    if prompt(first, "Out").is_some() {
        return Some("text");
    }
    if let Some(code) = prompt(first, "In") {
        if session
            && code.split_whitespace().next() == Some("%%capture")
            && s.lines().skip(1).any(|l| assignment(l.trim()))
        {
            return Some("python");
        }
        if code.starts_with("%%") || code.starts_with('!') {
            return None;
        }
        if session || code.starts_with("import ") || code.starts_with("print(") {
            return Some("python");
        }
    }
    if let Some(lang) = super::review::infer(s) {
        return Some(lang);
    }
    if !session {
        let typed = s.lines().map(str::trim).any(|line| {
            ["public ", "private ", "protected ", "String ", "boolean "]
                .iter()
                .any(|prefix| line.starts_with(prefix))
        });
        let same_section = |line: &&str| super::markdown::parse_atx_heading(line).is_none();
        let nearby = lines[..start]
            .iter()
            .rev()
            .map(AsRef::as_ref)
            .take_while(same_section)
            .chain(
                lines[(end + 1).min(lines.len())..]
                    .iter()
                    .map(AsRef::as_ref)
                    .take_while(same_section),
            );
        if typed
            && nearby.map(str::trim).any(|l| {
                l.starts_with("System.out.")
                    || l.starts_with("import java.")
                    || l.starts_with("public static void main(")
            })
            && super::review::valid_listing("java", s)
        {
            return Some("java");
        }
        return super::detect_code_language(body);
    }
    let previous = lines[..start]
        .iter()
        .rev()
        .map(AsRef::as_ref)
        .find(|s| !s.is_empty())
        .filter(|s| super::markdown::is_table_row(s));
    if let Some(row) = previous {
        let cols = row.trim_matches('|').split('|').count();
        if cols >= 3
            && !s.contains('\n')
            && s.split_whitespace().count() == cols
            && s.split_whitespace().all(|v| v.parse::<f64>().is_ok())
        {
            return Some("text");
        }
        if s.chars().all(|c| c.is_alphanumeric() || c == '_')
            && lines
                .iter()
                .skip(end + 1)
                .map(AsRef::as_ref)
                .find(|s| !s.is_empty())
                .is_some_and(super::markdown::is_table_row)
        {
            return Some("text");
        }
    }
    if first
        .split_once(':')
        .is_some_and(|(name, _)| name.ends_with("Error") || name == "Iteration" || name == "Image")
        || first.contains("torch.Size([") && !first.contains('=')
        || first.contains(": #")
        || first.contains("% missing")
        || first.contains(" [") && first.contains(": ") && first.contains("] [")
        || s.contains("\n===")
        || s.lines()
            .any(|line| line.trim_end().ends_with(':') && !line.contains('('))
            && s.contains("\n[")
        || first.starts_with('[')
            && first.contains(' ')
            && !first.contains(',')
            && !first.contains('=')
        || s.lines()
            .filter(|line| {
                line.split_whitespace().any(|w| w.parse::<f64>().is_ok())
                    && !line.contains(['=', ',', '('])
            })
            .count()
            >= 2
        || first.starts_with('\'') && s.ends_with("']") && !s.contains('=')
    {
        return Some("text");
    }
    if first.starts_with("return ")
        || s.lines().any(|l| {
            assignment(l.trim())
                || l.trim().split_once('(').is_some_and(|(name, _)| {
                    !name.is_empty()
                        && name
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.'))
                })
        })
        || first.contains(',')
            && s.ends_with(')')
            && s.lines().all(|l| l.trim().ends_with([',', ')']))
    {
        return Some("python");
    }
    super::detect_code_language(body)
}
