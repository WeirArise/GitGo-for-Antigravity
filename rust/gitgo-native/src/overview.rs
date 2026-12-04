use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use crate::json::JsonValue;
use crate::snapshot::{read_git_dir_marks, resolve_git_paths, run_git_bytes, GIT_MAX_BYTES};
use crate::status::parse_status_detailed;

fn first_line_truncated(msg: &str) -> String {
    let first = msg.split('\n').next().unwrap_or(msg);
    first.chars().take(200).collect()
}

fn probe_single_repo(repo_str: &str) -> JsonValue {
    let repo = Path::new(repo_str);
    let paths_res = resolve_git_paths(repo);
    let (git_dir, toplevel) = match paths_res {
        Ok(v) => v,
        Err(e) => {
            return JsonValue::Object(vec![
                ("path".to_string(), JsonValue::Str(repo_str.to_string())),
                ("ok".to_string(), JsonValue::Bool(false)),
                (
                    "error".to_string(),
                    JsonValue::Str(first_line_truncated(&e.message())),
                ),
            ]);
        }
    };

    let (state, _bisect) = read_git_dir_marks(&git_dir);

    let status_bytes = match run_git_bytes(
        repo,
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "--show-stash",
            "-z",
            "--untracked-files=normal",
        ],
        Some(GIT_MAX_BYTES),
    ) {
        Ok(b) => b,
        Err(e) => {
            return JsonValue::Object(vec![
                ("path".to_string(), JsonValue::Str(repo_str.to_string())),
                ("ok".to_string(), JsonValue::Bool(false)),
                (
                    "error".to_string(),
                    JsonValue::Str(first_line_truncated(&e.message())),
                ),
            ]);
        }
    };

    let raw_status = String::from_utf8_lossy(&status_bytes);
    let st = parse_status_detailed(&raw_status);
    let changes = st.files.len() as i64;
    let conflicts = st.files.iter().filter(|f| f.conflict).count() as i64;
    let detached = st.branch.is_none();
    let short_oid: String = st.oid.as_deref().unwrap_or("").chars().take(7).collect();

    // Newest tag by creatordate (matching `reposOverview`)
    let mut tag: Option<String> = None;
    let mut tag_at: Option<i64> = None;
    if let Ok(tag_bytes) = run_git_bytes(
        repo,
        &[
            "for-each-ref",
            "refs/tags",
            "--sort=-creatordate",
            "--count=1",
            "--format=%(refname:short)%09%(creatordate:unix)",
        ],
        Some(16 * 1024),
    ) {
        let t_raw = String::from_utf8_lossy(&tag_bytes);
        let t = t_raw.trim();
        if !t.is_empty() {
            let mut parts = t.split('\t');
            if let Some(name) = parts.next() {
                if !name.is_empty() {
                    tag = Some(name.to_string());
                    tag_at = parts
                        .next()
                        .and_then(|s| s.trim().parse::<i64>().ok())
                        .filter(|&n| n != 0);
                }
            }
        }
    }

    // Default remote URL (fast path: try `origin`, else fall back to first remote)
    let mut remote_url: Option<String> = None;
    if let Ok(url_bytes) = run_git_bytes(repo, &["remote", "get-url", "origin"], Some(8 * 1024)) {
        let u = String::from_utf8_lossy(&url_bytes).trim().to_string();
        if !u.is_empty() {
            remote_url = Some(u);
        }
    } else if let Ok(rem_bytes) = run_git_bytes(repo, &["remote"], Some(8 * 1024)) {
        let rem_str = String::from_utf8_lossy(&rem_bytes);
        if let Some(first_rem) = rem_str.split_whitespace().next() {
            if let Ok(url_bytes) =
                run_git_bytes(repo, &["remote", "get-url", first_rem], Some(8 * 1024))
            {
                let u = String::from_utf8_lossy(&url_bytes).trim().to_string();
                if !u.is_empty() {
                    remote_url = Some(u);
                }
            }
        }
    }

    // Custom gitcontrol.provider override (only checked if a remote exists)
    let mut provider_config: Option<String> = None;
    if remote_url.is_some() {
        if let Ok(cfg_bytes) = run_git_bytes(
            repo,
            &["config", "--get", "gitcontrol.provider"],
            Some(4096),
        ) {
            let p = String::from_utf8_lossy(&cfg_bytes)
                .trim()
                .to_ascii_lowercase();
            if !p.is_empty() {
                provider_config = Some(p);
            }
        }
    }

    let mut fields = vec![
        ("path".to_string(), JsonValue::Str(repo_str.to_string())),
        ("ok".to_string(), JsonValue::Bool(true)),
        ("toplevel".to_string(), JsonValue::Str(toplevel)),
        (
            "branch".to_string(),
            st.branch.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        ("detached".to_string(), JsonValue::Bool(detached)),
        ("oid".to_string(), JsonValue::Str(short_oid)),
        (
            "upstream".to_string(),
            st.upstream.map(JsonValue::Str).unwrap_or(JsonValue::Null),
        ),
        ("ahead".to_string(), JsonValue::Int(st.ahead)),
        ("behind".to_string(), JsonValue::Int(st.behind)),
        ("changes".to_string(), JsonValue::Int(changes)),
        ("conflicts".to_string(), JsonValue::Int(conflicts)),
        (
            "state".to_string(),
            state
                .map(|v| JsonValue::Str(v.to_string()))
                .unwrap_or(JsonValue::Null),
        ),
        ("stashes".to_string(), JsonValue::Int(st.stash_count)),
    ];

    if let Some(t) = tag {
        fields.push(("tag".to_string(), JsonValue::Str(t)));
        fields.push((
            "tagAt".to_string(),
            tag_at.map(JsonValue::Int).unwrap_or(JsonValue::Null),
        ));
    }
    if let Some(u) = remote_url {
        fields.push(("remoteUrl".to_string(), JsonValue::Str(u)));
    }
    if let Some(p) = provider_config {
        fields.push(("providerConfig".to_string(), JsonValue::Str(p)));
    }

    JsonValue::Object(fields)
}

/// Probe multiple local repositories concurrently with OS threads (`std::thread::scope`),
/// preserving the input ordering.
pub fn repos_summary(paths: &[String], max_concurrency: usize) -> JsonValue {
    if paths.is_empty() {
        return JsonValue::Array(Vec::new());
    }
    let hw = thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    let workers = max_concurrency.clamp(1, 16).min(hw.max(2)).min(paths.len());
    let next_idx = AtomicUsize::new(0);

    let slots: Vec<std::sync::Mutex<Option<JsonValue>>> = (0..paths.len())
        .map(|_| std::sync::Mutex::new(None))
        .collect();

    thread::scope(|s| {
        for _ in 0..workers {
            let next_ref = &next_idx;
            let slots_ref = &slots;
            s.spawn(move || loop {
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                if idx >= paths.len() {
                    break;
                }
                let res = probe_single_repo(&paths[idx]);
                if let Ok(mut guard) = slots_ref[idx].lock() {
                    *guard = Some(res);
                }
            });
        }
    });

    let results: Vec<JsonValue> = slots
        .into_iter()
        .map(|m| m.into_inner().ok().flatten().unwrap_or(JsonValue::Null))
        .collect();
    JsonValue::Array(results)
}

pub fn run_repos_summary(args: &[String]) {
    let mut concurrency: usize = 8;
    let mut paths: Vec<String> = Vec::new();
    for arg in args {
        if let Some(v) = arg.strip_prefix("--concurrency=") {
            if let Ok(n) = v.parse::<usize>() {
                concurrency = n;
            }
        } else {
            paths.push(arg.clone());
        }
    }
    let out = repos_summary(&paths, concurrency);
    println!("{}", out.to_json_string(false));
}
