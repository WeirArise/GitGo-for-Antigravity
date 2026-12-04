use std::io::{self, BufRead, BufWriter, Write};

use crate::json::{parse_json, JsonValue};
use crate::overview::repos_summary;
use crate::parsers::{parse_blame, parse_log, repo_blame, repo_log, DEFAULT_BLAME_MAX_LINES};
use crate::scan::scan_repos_json;
use crate::snapshot::repo_snapshot;
use crate::status::parse_status;

/// Handle a single decoded NDJSON request and return the response JSON object.
pub fn handle_request(req: &JsonValue) -> JsonValue {
    let id = req.get("id").cloned().unwrap_or(JsonValue::Null);
    let op = match req.get("op").and_then(JsonValue::as_str) {
        Some(s) => s,
        None => {
            return err_response(id, "missing or invalid 'op' field");
        }
    };
    let params = req.get("params");

    let res: Result<JsonValue, String> = match op {
        "ping" => Ok(JsonValue::Object(vec![
            ("ok".to_string(), JsonValue::Bool(true)),
            (
                "version".to_string(),
                JsonValue::Str(env!("CARGO_PKG_VERSION").to_string()),
            ),
            ("pid".to_string(), JsonValue::Int(std::process::id() as i64)),
        ])),
        "parse-status" => {
            let raw = params
                .and_then(|p| p.get("raw"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "parse-status requires string params.raw".to_string());
            raw.map(parse_status)
        }
        "parse-log" => {
            let raw = params
                .and_then(|p| p.get("raw"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "parse-log requires string params.raw".to_string());
            raw.map(parse_log)
        }
        "parse-blame" => {
            let raw = params
                .and_then(|p| p.get("raw"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "parse-blame requires string params.raw".to_string());
            let max_lines = params
                .and_then(|p| p.get("maxLines"))
                .and_then(JsonValue::as_usize)
                .unwrap_or(DEFAULT_BLAME_MAX_LINES);
            raw.map(|r| parse_blame(r, max_lines))
        }
        "repo-snapshot" => {
            let repo = params
                .and_then(|p| p.get("repo"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "repo-snapshot requires string params.repo".to_string());
            let untracked = params
                .and_then(|p| p.get("untracked"))
                .and_then(JsonValue::as_str)
                .unwrap_or("all");
            repo.and_then(|r| repo_snapshot(r, untracked))
        }
        "repo-log" => {
            let repo = params
                .and_then(|p| p.get("repo"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "repo-log requires string params.repo".to_string());
            let args = extract_string_array(params.and_then(|p| p.get("args")));
            repo.and_then(|r| repo_log(r, &args))
        }
        "repo-blame" => {
            let repo = params
                .and_then(|p| p.get("repo"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "repo-blame requires string params.repo".to_string());
            let file = params
                .and_then(|p| p.get("file"))
                .and_then(JsonValue::as_str)
                .ok_or_else(|| "repo-blame requires string params.file".to_string());
            let rev = params
                .and_then(|p| p.get("rev"))
                .and_then(JsonValue::as_str);
            let max_lines = params
                .and_then(|p| p.get("maxLines"))
                .and_then(JsonValue::as_usize)
                .unwrap_or(DEFAULT_BLAME_MAX_LINES);
            match (repo, file) {
                (Ok(r), Ok(f)) => repo_blame(r, rev, f, max_lines),
                (Err(e), _) | (_, Err(e)) => Err(e),
            }
        }
        "repos-summary" => {
            let paths = extract_string_array(params.and_then(|p| p.get("paths")));
            let concurrency = params
                .and_then(|p| p.get("concurrency"))
                .and_then(JsonValue::as_usize)
                .unwrap_or(8);
            Ok(repos_summary(&paths, concurrency))
        }
        "scan-repos" => {
            let roots = extract_string_array(params.and_then(|p| p.get("roots")));
            let max_depth = params
                .and_then(|p| p.get("maxDepth"))
                .and_then(JsonValue::as_usize)
                .unwrap_or(2);
            let limit = params
                .and_then(|p| p.get("limit"))
                .and_then(JsonValue::as_usize)
                .unwrap_or(200);
            let with_meta = params
                .and_then(|p| p.get("meta"))
                .and_then(JsonValue::as_bool)
                .unwrap_or(false);
            Ok(scan_repos_json(&roots, max_depth, limit, with_meta))
        }
        other => Err(format!("unknown daemon op: {other}")),
    };

    match res {
        Ok(result) => JsonValue::Object(vec![
            ("id".to_string(), id),
            ("ok".to_string(), JsonValue::Bool(true)),
            ("result".to_string(), result),
        ]),
        Err(msg) => err_response(id, &msg),
    }
}

fn extract_string_array(val: Option<&JsonValue>) -> Vec<String> {
    val.and_then(JsonValue::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(JsonValue::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn err_response(id: JsonValue, msg: &str) -> JsonValue {
    JsonValue::Object(vec![
        ("id".to_string(), id),
        ("ok".to_string(), JsonValue::Bool(false)),
        ("error".to_string(), JsonValue::Str(msg.to_string())),
    ])
}

/// Persistent NDJSON daemon over stdin/stdout; terminates cleanly on stdin EOF.
pub fn run_daemon() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = BufWriter::with_capacity(64 * 1024, stdout.lock());
    let mut line = String::new();

    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break, // EOF: parent closed stdin
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let resp = match parse_json(trimmed) {
                    Ok(req) => handle_request(&req),
                    Err(e) => err_response(JsonValue::Null, &format!("invalid json: {e}")),
                };
                let encoded = resp.to_json_string(false);
                if writer.write_all(encoded.as_bytes()).is_err()
                    || writer.write_all(b"\n").is_err()
                    || writer.flush().is_err()
                {
                    break; // broken pipe
                }
            }
            Err(_) => break,
        }
    }
}
