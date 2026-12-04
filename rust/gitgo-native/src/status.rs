use std::io::{self, Read};

use crate::json::JsonValue;

pub const STATUS_MAX: usize = 3000;

#[derive(Debug, Clone)]
pub struct StatusFile {
    pub path: String,
    pub orig: Option<String>,
    pub x: String,
    pub y: String,
    pub untracked: bool,
    pub conflict: bool,
}

#[derive(Debug, Clone)]
pub struct ParsedStatus {
    pub branch: Option<String>,
    pub oid: Option<String>,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub stash_count: i64,
    pub files: Vec<StatusFile>,
}

/// Detailed parser for `git status --porcelain=v2 --branch --show-stash -z`,
/// matching `worker/main.mjs::parseStatus(raw)` + `# stash <n>` extraction.
pub fn parse_status_detailed(raw: &str) -> ParsedStatus {
    let parts: Vec<&str> = raw.split('\0').collect();
    let mut branch: Option<String> = None;
    let mut oid: Option<String> = None;
    let mut upstream: Option<String> = None;
    let mut ahead: i64 = 0;
    let mut behind: i64 = 0;
    let mut stash_count: i64 = 0;
    let mut files: Vec<StatusFile> = Vec::new();

    let mut i = 0;
    while i < parts.len() {
        let line = parts[i];
        i += 1;
        if line.is_empty() {
            continue;
        }
        if let Some(rest_after_hash) = line.strip_prefix("# ") {
            let mut split = rest_after_hash.splitn(2, ' ');
            let key = split.next().unwrap_or("");
            let val = split.next().unwrap_or("");
            match key {
                "branch.head" => {
                    branch = if val == "(detached)" {
                        None
                    } else {
                        Some(val.to_string())
                    };
                }
                "branch.oid" => {
                    oid = if val == "(initial)" {
                        None
                    } else {
                        Some(val.to_string())
                    };
                }
                "branch.upstream" => {
                    upstream = Some(val.to_string());
                }
                "branch.ab" => {
                    let mut nums = val.split_whitespace();
                    if let (Some(a), Some(b)) = (nums.next(), nums.next()) {
                        if let (Some(ap), Some(bp)) = (a.strip_prefix('+'), b.strip_prefix('-')) {
                            if let (Ok(an), Ok(bn)) = (ap.parse::<i64>(), bp.parse::<i64>()) {
                                ahead = an;
                                behind = bn;
                            }
                        }
                    }
                }
                "stash" => {
                    if let Ok(n) = val.trim().parse::<i64>() {
                        stash_count = n;
                    }
                }
                _ => {}
            }
            continue;
        }

        let first = line.as_bytes()[0];
        match first {
            b'?' => {
                let path = line.get(2..).unwrap_or("").to_string();
                files.push(StatusFile {
                    path,
                    orig: None,
                    x: "?".to_string(),
                    y: "?".to_string(),
                    untracked: true,
                    conflict: false,
                });
            }
            b'1' => {
                let f: Vec<&str> = line.split(' ').collect();
                if f.len() >= 9 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[8..].join(" ");
                    files.push(StatusFile {
                        path,
                        orig: None,
                        x: xy[0].to_string(),
                        y: xy[1].to_string(),
                        untracked: false,
                        conflict: false,
                    });
                }
            }
            b'2' => {
                let f: Vec<&str> = line.split(' ').collect();
                let orig = parts.get(i).copied().unwrap_or("").to_string();
                i += 1;
                if f.len() >= 10 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[9..].join(" ");
                    files.push(StatusFile {
                        path,
                        orig: Some(orig),
                        x: xy[0].to_string(),
                        y: xy[1].to_string(),
                        untracked: false,
                        conflict: false,
                    });
                }
            }
            b'u' => {
                let f: Vec<&str> = line.split(' ').collect();
                if f.len() >= 11 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[10..].join(" ");
                    files.push(StatusFile {
                        path,
                        orig: None,
                        x: xy[0].to_string(),
                        y: xy[1].to_string(),
                        untracked: false,
                        conflict: true,
                    });
                }
            }
            _ => {}
        }
    }

    ParsedStatus {
        branch,
        oid,
        upstream,
        ahead,
        behind,
        stash_count,
        files,
    }
}

pub fn status_files_to_json(files: &[StatusFile]) -> JsonValue {
    let items: Vec<JsonValue> = files
        .iter()
        .map(|f| {
            let mut entries = vec![("path".to_string(), JsonValue::Str(f.path.clone()))];
            if let Some(ref orig) = f.orig {
                entries.push(("orig".to_string(), JsonValue::Str(orig.clone())));
            }
            entries.push(("x".to_string(), JsonValue::Str(f.x.clone())));
            entries.push(("y".to_string(), JsonValue::Str(f.y.clone())));
            if f.untracked {
                entries.push(("untracked".to_string(), JsonValue::Bool(true)));
            }
            if f.conflict {
                entries.push(("conflict".to_string(), JsonValue::Bool(true)));
            }
            JsonValue::Object(entries)
        })
        .collect();
    JsonValue::Array(items)
}

/// Exact parity implementation of `worker/main.mjs::parseStatus(raw)` for
/// `git status --porcelain=v2 --branch --show-stash -z`.
pub fn parse_status(raw: &str) -> JsonValue {
    let st = parse_status_detailed(raw);
    JsonValue::Object(vec![
        (
            "branch".to_string(),
            st.branch.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        (
            "oid".to_string(),
            st.oid.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        (
            "upstream".to_string(),
            st.upstream.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        ("ahead".to_string(), JsonValue::Int(st.ahead)),
        ("behind".to_string(), JsonValue::Int(st.behind)),
        ("files".to_string(), status_files_to_json(&st.files)),
    ])
}

pub fn run_parse_status() {
    let mut raw = String::new();
    let _ = io::stdin().read_to_string(&mut raw);
    let out = parse_status(&raw);
    println!("{}", out.to_json_string(false));
}
