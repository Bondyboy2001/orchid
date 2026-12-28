use super::*;
use std::{
    io::{BufRead, BufReader, BufWriter, Write},
    process::{Child, ChildStdin, ChildStdout, Stdio},
    sync::{LazyLock, Mutex, Once},
};

struct Worker {
    child: Child,
    stdin: Option<BufWriter<ChildStdin>>,
    stdout: BufReader<ChildStdout>,
    line: String,
}

impl Worker {
    fn spawn(tool: &str, args: &[&str]) -> Option<Self> {
        let mut child = recovery::find_tool(tool, |command| {
            command
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .env_remove("NODE_OPTIONS")
                .spawn()
                .ok()
        })?;
        let stdin = BufWriter::new(child.stdin.take()?);
        let stdout = BufReader::new(child.stdout.take()?);
        Some(Self {
            child,
            stdin: Some(stdin),
            stdout,
            line: String::new(),
        })
    }

    fn request(&mut self, data: &Value) -> Option<Value> {
        let stdin = self.stdin.as_mut()?;
        serde_json::to_writer(&mut *stdin, data).ok()?;
        stdin.write_all(b"\n").ok()?;
        stdin.flush().ok()?;
        self.line.clear();
        let n = self.stdout.read_line(&mut self.line).ok()?;
        (n > 0)
            .then(|| serde_json::from_str(&self.line).ok())
            .flatten()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct WorkerPool {
    tool: &'static str,
    args: &'static [&'static str],
    max_idle: usize,
    idle: Mutex<Vec<Worker>>,
}

impl WorkerPool {
    fn new(tool: &'static str, args: &'static [&'static str], max_idle: usize) -> Self {
        Self {
            tool,
            args,
            max_idle,
            idle: Mutex::new(Vec::new()),
        }
    }

    fn call(&self, build: impl Fn(bool) -> Value) -> Option<Value> {
        let idle = self.idle.lock().unwrap().pop();
        if let Some(mut worker) = idle
            && let Some(result) = worker.request(&build(false))
        {
            self.release(worker);
            return Some(result);
        }
        let mut worker = Worker::spawn(self.tool, self.args)?;
        let result = worker.request(&build(true))?;
        self.release(worker);
        Some(result)
    }

    fn prewarm(&self, count: usize, init: impl Fn() -> Value + Sync) {
        let need = count.saturating_sub(self.idle.lock().unwrap().len());
        if need == 0 {
            return;
        }
        std::thread::scope(|s| {
            let handles: Vec<_> = (0..need)
                .map(|_| {
                    s.spawn(|| {
                        let mut worker = Worker::spawn(self.tool, self.args)?;
                        worker.request(&init())?;
                        Some(worker)
                    })
                })
                .collect();
            for h in handles {
                if let Ok(Some(worker)) = h.join() {
                    self.release(worker);
                }
            }
        });
    }

    fn release(&self, worker: Worker) {
        let mut idle = self.idle.lock().unwrap();
        if idle.len() < self.max_idle {
            idle.push(worker);
        }
    }
}

static TEMML_LIB: &str = include_str!("../../../node_modules/temml/dist/temml.min.js");

pub(super) fn warm_workers() {
    static STARTED: Once = Once::new();
    STARTED.call_once(|| {
        let _ = std::thread::Builder::new()
            .name("textbook-worker-warm".into())
            .spawn(|| {
                NODE_POOL.prewarm(2, || json!({"library": TEMML_LIB, "formulas": []}));
            });
    });
}

static NODE_POOL: LazyLock<WorkerPool> =
    LazyLock::new(|| WorkerPool::new("node", &["-e", include_str!("render.cjs")], 2));

pub(super) fn inspect(text: &str, pdf: &PdfText, opts: &FixOptions) -> (String, Value) {
    let (normalized, mut native) = review::analyze(text, pdf.text(), opts.lint_spacing);
    let empty: [Value; 0] = [];
    let ranges = if opts.tag_code_blocks {
        native["notebookRanges"]
            .as_array()
            .map_or(&empty[..], Vec::as_slice)
    } else {
        &empty[..]
    };
    let mut report = super::cell_quality::analyze(&super::cell_quality::Request {
        text: &normalized,
        pdf,
        ranges,
        unwrap: opts.unwrap_lines,
        structure: opts.lint_spacing,
        code: opts.tag_code_blocks,
    });
    let mut checks = Vec::new();
    for entry in report["repairs"].as_array().into_iter().flatten() {
        if entry["confidence"] == evidence::FOR_REVIEW {
            checks
                .push(json!({"line":entry["line"],"message":entry["reason"],"page":entry["page"]}));
        }
    }
    native["review"].as_array_mut().unwrap().extend(checks);
    report["stats"]["mathSpacing"] = native["spacing"].clone();
    report["confidence"] = json!({"deterministic":{"spacing":native["spacing"],"prompts":report["stats"]["barePrompts"],"tables":report["stats"]["tableRepairs"]},"pdfConfirmed":report["evidence"],"review":native["review"],"ambiguous":report["issues"]});
    report["native"] = native;
    let candidate = report["text"].take();
    let formulas = report["formulas"].take();
    report["pdfAvailable"] = json!(!pdf.is_empty());
    report["math"] = render(&formulas);
    report["confidence"]["cells"] = report["decisions"].take();
    let next = candidate.as_str().unwrap_or(text);
    if next != text && protected_blocks(text).0 != protected_blocks(next).0 {
        report["rejected"] = json!("image markup changed");
        return (text.to_owned(), report);
    }
    (next.to_owned(), report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notebook_and_math_are_checked_without_running_cells() {
        let input = "~~~js\nOut[1]: literal\n~~~\n\n~~~python\nraise Exception()\n~~~\n\n```python\nIn [1]: import numpy as np\n```\n\n```python\nIn [2]: x = np.array([1,\n```\n\n```python\n2])\n```\n\nOut [2] : 3\n\n$p$ -value and $x$ th\n\n$$\\frac{1}{}{$$\n";
        let (out, report) = inspect(input, &PdfText::default(), &FixOptions::default());
        assert_eq!(report["stats"]["mergedCells"], 1);
        assert_eq!(report["stats"]["barePrompts"], 1);
        assert!(out.contains("$p$-value and $x$th"));
        assert!(out.contains("~~~js\nOut[1]: literal"));
        assert_eq!(report["math"]["errors"].as_array().unwrap().len(), 1);
        assert_eq!(
            inspect(&out, &PdfText::default(), &FixOptions::default()).0,
            out
        );
    }

    #[test]
    fn a_quoted_formula_over_several_lines_is_checked() {
        let input = "> $$\n> a\n> > b\n> $$\n\n> $$\n> \\frac{1}{}{\n> $$\n";
        let (_, report) = inspect(input, &PdfText::default(), &FixOptions::default());
        assert_eq!(report["math"]["display"], 2);
        let errors = report["math"]["errors"].as_array().unwrap();
        assert_eq!(errors.len(), 1, "{errors:?}");
    }

    #[test]
    fn tagging_keeps_pdf_listing_coverage() {
        let row = "System.err.println(temperature);";
        for tag in ["", "java"] {
            let input = format!("```{tag}\n{row}\n```\n");
            let (_, report) = inspect(&input, &PdfText::new(row), &FixOptions::default());
            assert_eq!(report["stats"]["listingCompared"], 1);
            assert_eq!(report["stats"]["listingExact"], 1);
        }
    }

    #[test]
    fn repair_requires_source_evidence_and_preserves_ambiguous_lines() {
        let input = "```python\nIn [1]: import numpy as np\n```\n\n```python\nIn [2]: y = np.arange(count)[:2]\n```\n";
        let opts = FixOptions::default();
        assert_eq!(inspect(input, &PdfText::default(), &opts).0, input);
        let pdf = "y = np.arange(count)[::2]";
        let (out, report) = inspect(input, &PdfText::new(pdf), &opts);
        assert_eq!(report["stats"]["pdfCorrections"], 1);
        assert!(out.contains("[::2]"));
        assert_eq!(
            inspect(
                input,
                &PdfText::new(format!("{pdf}\ny = np.arange(count)[:2]")),
                &opts
            )
            .0,
            input
        );
    }
}

fn render(formulas: &Value) -> Value {
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};

    type Key = (String, bool);
    type Cache = HashMap<Key, Option<String>>;
    static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(Mutex::default);
    let rows = formulas.as_array().expect("formula list");
    let mut known = Cache::new();
    let mut pending = Vec::new();
    let mut display = 0;
    let mut reused = 0;
    let key = |row: &Value| {
        (
            row[1].as_str().unwrap_or_default().to_owned(),
            row[2] == true,
        )
    };
    {
        let cache = CACHE.lock().unwrap();
        for row in rows {
            let k = key(row);
            display += usize::from(k.1);
            if let Some(hit) = cache.get(&k) {
                reused += 1;
                known.entry(k).or_insert_with(|| hit.clone());
            } else if let std::collections::hash_map::Entry::Vacant(e) = known.entry(k) {
                pending.push(json!([pending.len(), e.key().0, e.key().1]));
                e.insert(None);
            }
        }
    }
    if !pending.is_empty() {
        let render_chunk = |chunk: &[Value]| {
            NODE_POOL.call(|fresh| {
                if fresh {
                    json!({"library":TEMML_LIB,"formulas":chunk})
                } else {
                    json!({"formulas":chunk})
                }
            })
        };
        let results: Option<Vec<Value>> = if pending.len() >= 400 {
            let mid = pending.len() / 2;
            let (left, right) = pending.split_at(mid);
            std::thread::scope(|s| {
                let h = s.spawn(|| render_chunk(right));
                let a = render_chunk(left)?;
                let b = h.join().ok().flatten()?;
                Some(vec![a, b])
            })
        } else {
            render_chunk(&pending).map(|r| vec![r])
        };
        let Some(results) = results else {
            return json!({"unavailable":"Temml validation unavailable"});
        };
        for result in results {
            for error in result["errors"].as_array().unwrap() {
                let idx = error[0].as_u64().unwrap() as usize;
                known.insert(key(&pending[idx]), error[1].as_str().map(str::to_owned));
            }
        }
        let mut cache = CACHE.lock().unwrap();
        if cache.len() + pending.len() > 16384 {
            cache.clear();
        }
        for item in pending.iter().take(16384) {
            let k = key(item);
            if k.0.len() <= 2048 {
                cache.insert(k.clone(), known[&k].clone());
            }
        }
    }
    let errors: Vec<_> = rows
        .iter()
        .filter_map(|row| known[&key(row)].as_ref().map(|msg| json!([row[0], msg])))
        .collect();
    json!({"total":rows.len(),"display":display,"errors":errors,"reused":reused,"rendered":pending.len()})
}

#[test]
fn incremental_checks_remap_cached_errors_when_text_moves() {
    let first = "# Chapter 1\n\n$$\\frac{1}{}{$$\n\n~~~rust\nfn main( {\n~~~";
    let (_, before) = inspect(first, &PdfText::default(), &FixOptions::default());
    let (_, after) = inspect(
        &format!("Preface\n\n{first}"),
        &PdfText::default(),
        &FixOptions::default(),
    );
    assert_eq!(after["math"]["reused"], 1);
    assert_eq!(after["math"]["errors"][0][0], 5);
    assert!(after["native"]["reusedSections"].as_u64().unwrap() >= 1);
    assert_eq!(
        after["native"]["review"][0]["line"].as_u64().unwrap(),
        before["native"]["review"][0]["line"].as_u64().unwrap() + 2
    );
}

#[test]
fn exercise_alignment_requires_unique_prose_and_number_evidence() {
    let question = "Explain the motion of a spinning sphere in a vacuum.";
    let next = "Compute the angular velocity after the collision.";
    let raw = format!("1. {question}\n\n2. {next}");
    let printed = format!("7. {question}\n8. {next}");
    let pdf = PdfText::new(printed.as_str());
    let opts = FixOptions::default();
    let (fixed, report) = inspect(&raw, &pdf, &opts);
    assert_eq!(fixed, format!("7. {question}\n\n8. {next}"));
    assert_eq!(report["repairs"][0]["page"], 1);
    assert_eq!(inspect(&fixed, &pdf, &opts).0, fixed);
    for source in [
        String::new(),
        format!("{printed}\x0c{printed}"),
        format!("9. {question}"),
    ] {
        assert_eq!(inspect(&raw, &PdfText::new(source), &opts).0, raw);
    }
}

#[test]
fn source_evidence_cannot_rewrite_strings_or_ambiguous_code() {
    let code = "m = np.einsum('ac,bc->ab', x, y)";
    let target = code.replace("bc->", "cb->");
    let input = format!("\x60\x60\x60python\n{code}\n\x60\x60\x60\n");
    let opts = FixOptions::default();
    assert!(
        inspect(&input, &PdfText::new(target.as_str()), &opts)
            .0
            .contains(&target)
    );
    for pdf in [
        format!("{code}\n{target}"),
        format!("{target}\n{target}"),
        target.replace("x, y", "z, y"),
    ] {
        assert_eq!(inspect(&input, &PdfText::new(pdf), &opts).0, input);
    }
    let literal = input.replace(code, &format!("s = \"{code}\""));
    assert_eq!(
        inspect(
            &literal,
            &PdfText::new(literal.replace(code, &target)),
            &opts
        )
        .0,
        literal
    );
}
