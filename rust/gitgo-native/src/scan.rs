use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::json::JsonValue;
use crate::sync::resolve_path;

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    "vendor",
    "dist",
    "build",
    "target",
    ".venv",
    "venv",
    ".cache",
];

fn should_skip(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    SKIP_DIRS.iter().any(|s| s.eq_ignore_ascii_case(name))
}

/// Scan roots up to `max_depth` levels deep for folders containing `.git`, matching JS `scanForRepos`.
pub fn scan_for_repos(roots: &[String], max_depth: usize, limit: usize) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for raw in roots {
        if raw.trim().is_empty() {
            continue;
        }
        let resolved = resolve_path(raw.trim());
        if resolved.exists() {
            walk(&resolved, 0, max_depth, limit, &mut found);
        }
    }
    found
}

fn walk(dir: &Path, depth: usize, max_depth: usize, limit: usize, found: &mut Vec<PathBuf>) {
    if found.len() >= limit {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };

    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let name = name_os.to_string_lossy();
        if name == ".git" {
            found.push(dir.to_path_buf());
            return;
        }
        if depth < max_depth && !should_skip(&name) {
            if let Ok(ft) = entry.file_type() {
                if ft.is_dir() {
                    subdirs.push(entry.path());
                }
            }
        }
    }
    subdirs.sort();
    for sub in subdirs {
        if found.len() >= limit {
            break;
        }
        walk(&sub, depth + 1, max_depth, limit, found);
    }
}

/// Resolve the real gitdir for a repo (supporting both `.git/` directory and worktree `.git` file).
fn resolve_git_dir(repo: &Path) -> Option<PathBuf> {
    let dot_git = repo.join(".git");
    let meta = fs::metadata(&dot_git).ok()?;
    if meta.is_dir() {
        return Some(dot_git);
    }
    if meta.is_file() {
        let content = fs::read_to_string(&dot_git).ok()?;
        let line = content.lines().next()?.trim();
        let rel = line.strip_prefix("gitdir:")?.trim();
        let p = Path::new(rel);
        return Some(if p.is_absolute() {
            p.to_path_buf()
        } else {
            resolve_path(&repo.join(p).to_string_lossy())
        });
    }
    None
}

/// Read branch name directly from `.git/HEAD` without spawning a `git` subprocess.
pub fn read_branch_fast(repo: &Path) -> String {
    let Some(git_dir) = resolve_git_dir(repo) else {
        return "HEAD".to_string();
    };
    let head = match fs::read_to_string(git_dir.join("HEAD")) {
        Ok(s) => s,
        Err(_) => return "HEAD".to_string(),
    };
    let line = head.trim();
    if let Some(ref_path) = line.strip_prefix("ref:") {
        let r = ref_path.trim();
        if let Some(branch) = r.strip_prefix("refs/heads/") {
            return branch.to_string();
        }
        return r.to_string();
    }
    "HEAD".to_string()
}

pub fn read_mtime_ms(repo: &Path) -> i64 {
    let dot_git = repo.join(".git");
    let target = if dot_git.exists() {
        dot_git
    } else {
        repo.to_path_buf()
    };
    fs::metadata(target)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn scan_repos_json(
    roots: &[String],
    max_depth: usize,
    limit: usize,
    with_meta: bool,
) -> JsonValue {
    let repos = scan_for_repos(roots, max_depth, limit);
    if !with_meta {
        return JsonValue::Array(
            repos
                .into_iter()
                .map(|p| JsonValue::Str(p.to_string_lossy().into_owned()))
                .collect(),
        );
    }

    let mut items: Vec<(i64, JsonValue)> = repos
        .into_iter()
        .map(|p| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            let branch = read_branch_fast(&p);
            let mtime = read_mtime_ms(&p);
            let obj = JsonValue::Object(vec![
                (
                    "path".to_string(),
                    JsonValue::Str(p.to_string_lossy().into_owned()),
                ),
                ("name".to_string(), JsonValue::Str(name.clone())),
                ("repoName".to_string(), JsonValue::Str(name)),
                ("branch".to_string(), JsonValue::Str(branch)),
                ("mtime".to_string(), JsonValue::Int(mtime)),
            ]);
            (mtime, obj)
        })
        .collect();
    items.sort_by_key(|a| std::cmp::Reverse(a.0));
    JsonValue::Array(items.into_iter().map(|(_, v)| v).collect())
}

pub fn run_scan_repos(args: &[String]) {
    let mut max_depth: usize = 2;
    let mut limit: usize = 200;
    let mut with_meta = false;
    let mut roots: Vec<String> = Vec::new();

    for arg in args {
        if let Some(v) = arg.strip_prefix("--max-depth=") {
            if let Ok(n) = v.parse::<usize>() {
                max_depth = n;
            }
        } else if let Some(v) = arg.strip_prefix("--limit=") {
            if let Ok(n) = v.parse::<usize>() {
                limit = n;
            }
        } else if arg == "--meta" {
            with_meta = true;
        } else {
            roots.push(arg.clone());
        }
    }

    let out = scan_repos_json(&roots, max_depth, limit, with_meta);
    println!("{}", out.to_json_string(false));
}
