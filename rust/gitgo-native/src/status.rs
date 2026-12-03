use std::io::{self, Read};

use crate::json::JsonValue;

/// Exact parity implementation of `worker/main.mjs::parseStatus(raw)` for
/// `git status --porcelain=v2 --branch --show-stash -z`.
pub fn parse_status(raw: &str) -> JsonValue {
    let parts: Vec<&str> = raw.split('\0').collect();
    let mut branch: Option<String> = None;
    let mut oid: Option<String> = None;
    let mut upstream: Option<String> = None;
    let mut ahead: i64 = 0;
    let mut behind: i64 = 0;
    let mut files: Vec<JsonValue> = Vec::new();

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
                _ => {}
            }
            continue;
        }

        let first = line.as_bytes()[0];
        match first {
            b'?' => {
                let path = line.get(2..).unwrap_or("").to_string();
                files.push(JsonValue::Object(vec![
                    ("path".to_string(), JsonValue::Str(path)),
                    ("x".to_string(), JsonValue::Str("?".to_string())),
                    ("y".to_string(), JsonValue::Str("?".to_string())),
                    ("untracked".to_string(), JsonValue::Bool(true)),
                ]));
            }
            b'1' => {
                let f: Vec<&str> = line.split(' ').collect();
                if f.len() >= 9 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[8..].join(" ");
                    files.push(JsonValue::Object(vec![
                        ("path".to_string(), JsonValue::Str(path)),
                        ("x".to_string(), JsonValue::Str(xy[0].to_string())),
                        ("y".to_string(), JsonValue::Str(xy[1].to_string())),
                    ]));
                }
            }
            b'2' => {
                let f: Vec<&str> = line.split(' ').collect();
                let orig = parts.get(i).copied().unwrap_or("").to_string();
                i += 1;
                if f.len() >= 10 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[9..].join(" ");
                    files.push(JsonValue::Object(vec![
                        ("path".to_string(), JsonValue::Str(path)),
                        ("orig".to_string(), JsonValue::Str(orig)),
                        ("x".to_string(), JsonValue::Str(xy[0].to_string())),
                        ("y".to_string(), JsonValue::Str(xy[1].to_string())),
                    ]));
                }
            }
            b'u' => {
                let f: Vec<&str> = line.split(' ').collect();
                if f.len() >= 11 && f[1].len() >= 2 {
                    let xy: Vec<char> = f[1].chars().collect();
                    let path = f[10..].join(" ");
                    files.push(JsonValue::Object(vec![
                        ("path".to_string(), JsonValue::Str(path)),
                        ("x".to_string(), JsonValue::Str(xy[0].to_string())),
                        ("y".to_string(), JsonValue::Str(xy[1].to_string())),
                        ("conflict".to_string(), JsonValue::Bool(true)),
                    ]));
                }
            }
            _ => {}
        }
    }

    JsonValue::Object(vec![
        (
            "branch".to_string(),
            branch.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        (
            "oid".to_string(),
            oid.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        (
            "upstream".to_string(),
            upstream.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        ("ahead".to_string(), JsonValue::Int(ahead)),
        ("behind".to_string(), JsonValue::Int(behind)),
        ("files".to_string(), JsonValue::Array(files)),
    ])
}

pub fn run_parse_status() {
    let mut raw = String::new();
    let _ = io::stdin().read_to_string(&mut raw);
    let out = parse_status(&raw);
    println!("{}", out.to_json_string(false));
}
