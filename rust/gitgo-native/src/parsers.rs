use std::collections::HashMap;
use std::io::{self, Read};
use std::path::Path;

use crate::json::JsonValue;
use crate::snapshot::{run_git_bytes, GIT_MAX_BYTES};

const SEP: char = '\x1f';
const REC: char = '\x1e';
pub const DEFAULT_BLAME_MAX_LINES: usize = 20_000;

/// Exact parity implementation of `worker/main.mjs::logUncached` record parser for:
/// `--format=%H\x1f%P\x1f%an\x1f%ae\x1f%at\x1f%D\x1f%s\x1e`
pub fn parse_log(raw: &str) -> JsonValue {
    let mut commits: Vec<JsonValue> = Vec::new();
    for rec in raw.split(REC) {
        let r = rec.strip_prefix('\n').unwrap_or(rec);
        if r.is_empty() {
            continue;
        }
        let mut fields = r.split(SEP);
        let hash = fields.next().unwrap_or("");
        let parents_str = fields.next().unwrap_or("");
        let author = fields.next().unwrap_or("");
        let email = fields.next().unwrap_or("");
        let time_str = fields.next().unwrap_or("");
        let refs_str = fields.next().unwrap_or("");
        let subject = fields.next().unwrap_or("");

        let parents: Vec<JsonValue> = if parents_str.is_empty() {
            Vec::new()
        } else {
            parents_str
                .split(' ')
                .map(|p| JsonValue::Str(p.to_string()))
                .collect()
        };

        let refs: Vec<JsonValue> = if refs_str.is_empty() {
            Vec::new()
        } else {
            refs_str
                .split(", ")
                .map(|rf| JsonValue::Str(rf.to_string()))
                .collect()
        };

        let time = parse_js_number_to_json(time_str);

        commits.push(JsonValue::Object(vec![
            ("hash".to_string(), JsonValue::Str(hash.to_string())),
            ("parents".to_string(), JsonValue::Array(parents)),
            ("author".to_string(), JsonValue::Str(author.to_string())),
            ("email".to_string(), JsonValue::Str(email.to_string())),
            ("time".to_string(), time),
            ("refs".to_string(), JsonValue::Array(refs)),
            ("subject".to_string(), JsonValue::Str(subject.to_string())),
        ]));
    }
    JsonValue::Array(commits)
}

fn parse_js_number_to_json(s: &str) -> JsonValue {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return JsonValue::Int(0);
    }
    if let Ok(n) = trimmed.parse::<i64>() {
        return JsonValue::Int(n);
    }
    if let Ok(f) = trimmed.parse::<f64>() {
        if f.is_finite() {
            return JsonValue::Number(f);
        }
    }
    JsonValue::Null
}

/// Checks `/^[0-9a-f]{40} \d+ \d+/` without regex dependencies.
fn is_blame_header(line: &str) -> bool {
    let b = line.as_bytes();
    if b.len() < 44 {
        return false;
    }
    for &c in &b[..40] {
        if !matches!(c, b'0'..=b'9' | b'a'..=b'f') {
            return false;
        }
    }
    if b[40] != b' ' {
        return false;
    }
    let mut pos = 41;
    let start1 = pos;
    while pos < b.len() && b[pos].is_ascii_digit() {
        pos += 1;
    }
    if pos == start1 || pos >= b.len() || b[pos] != b' ' {
        return false;
    }
    pos += 1;
    let start2 = pos;
    while pos < b.len() && b[pos].is_ascii_digit() {
        pos += 1;
    }
    pos > start2
}

struct BlameCommit {
    hash: String,
    author: Option<String>,
    time: Option<JsonValue>,
    summary: Option<String>,
}

/// Exact parity implementation of `worker/main.mjs::blame` porcelain parser.
pub fn parse_blame(raw: &str, max_lines: usize) -> JsonValue {
    let mut order: Vec<String> = Vec::new();
    let mut meta: HashMap<String, BlameCommit> = HashMap::new();
    let mut lines: Vec<JsonValue> = Vec::new();
    let mut cur_hash: Option<String> = None;

    for l in raw.split('\n') {
        if is_blame_header(l) {
            let hash = l[..40].to_string();
            if !meta.contains_key(&hash) {
                order.push(hash.clone());
                meta.insert(
                    hash.clone(),
                    BlameCommit {
                        hash: hash.clone(),
                        author: None,
                        time: None,
                        summary: None,
                    },
                );
            }
            cur_hash = Some(hash);
        } else if let Some(rest) = l.strip_prefix('\t') {
            if let Some(ref h) = cur_hash {
                if lines.len() < max_lines {
                    lines.push(JsonValue::Object(vec![
                        ("h".to_string(), JsonValue::Str(h.clone())),
                        ("t".to_string(), JsonValue::Str(rest.to_string())),
                    ]));
                }
            }
        } else if let Some(ref h) = cur_hash {
            if let Some(sp) = l.find(' ') {
                let k = &l[..sp];
                let v = &l[sp + 1..];
                if let Some(entry) = meta.get_mut(h) {
                    match k {
                        "author" => entry.author = Some(v.to_string()),
                        "author-time" => entry.time = Some(parse_js_number_to_json(v)),
                        "summary" => entry.summary = Some(v.to_string()),
                        _ => {}
                    }
                }
            }
        }
    }

    let mut commit_entries: Vec<(String, JsonValue)> = Vec::with_capacity(order.len());
    for hash in order {
        if let Some(c) = meta.remove(&hash) {
            let mut fields = vec![("hash".to_string(), JsonValue::Str(c.hash))];
            if let Some(author) = c.author {
                fields.push(("author".to_string(), JsonValue::Str(author)));
            }
            if let Some(time) = c.time {
                fields.push(("time".to_string(), time));
            }
            if let Some(summary) = c.summary {
                fields.push(("summary".to_string(), JsonValue::Str(summary)));
            }
            commit_entries.push((hash, JsonValue::Object(fields)));
        }
    }

    JsonValue::Object(vec![
        ("commits".to_string(), JsonValue::Object(commit_entries)),
        ("lines".to_string(), JsonValue::Array(lines)),
    ])
}

pub fn run_parse_log() {
    let mut raw = String::new();
    let _ = io::stdin().read_to_string(&mut raw);
    let out = parse_log(&raw);
    println!("{}", out.to_json_string(false));
}

pub fn run_parse_blame(args: &[String]) {
    let mut max_lines = DEFAULT_BLAME_MAX_LINES;
    for arg in args {
        if let Some(v) = arg.strip_prefix("--max-lines=") {
            if let Ok(n) = v.parse::<usize>() {
                max_lines = n;
            }
        }
    }
    let mut raw = String::new();
    let _ = io::stdin().read_to_string(&mut raw);
    let out = parse_blame(&raw, max_lines);
    println!("{}", out.to_json_string(false));
}

/// Execute `git <args>` directly in Rust and parse the log records in-process,
/// avoiding Node -> Rust raw stdout JSON serialization overhead.
pub fn repo_log(repo_str: &str, args: &[String]) -> Result<JsonValue, String> {
    let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let bytes = run_git_bytes(Path::new(repo_str), &arg_refs, Some(GIT_MAX_BYTES))
        .map_err(|e| e.message())?;
    let raw = String::from_utf8_lossy(&bytes);
    Ok(parse_log(&raw))
}

/// Execute `git blame --porcelain` directly in Rust and parse in-process,
/// avoiding Node -> Rust raw stdout JSON serialization overhead.
pub fn repo_blame(
    repo_str: &str,
    rev: Option<&str>,
    file: &str,
    max_lines: usize,
) -> Result<JsonValue, String> {
    let mut args: Vec<&str> = vec!["blame", "--porcelain"];
    if let Some(r) = rev {
        if !r.is_empty() {
            args.push(r);
        }
    }
    args.push("--");
    args.push(file);
    let bytes =
        run_git_bytes(Path::new(repo_str), &args, Some(GIT_MAX_BYTES)).map_err(|e| e.message())?;
    let raw = String::from_utf8_lossy(&bytes);
    Ok(parse_blame(&raw, max_lines))
}
