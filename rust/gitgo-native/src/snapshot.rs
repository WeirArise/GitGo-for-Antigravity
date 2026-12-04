use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use crate::json::JsonValue;
use crate::sha1::sha1_hex;
use crate::status::{parse_status_detailed, status_files_to_json, STATUS_MAX};
use crate::sync::resolve_path;

pub const GIT_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub enum GitRunError {
    TooLarge,
    Failed(String),
}

impl GitRunError {
    pub fn message(&self) -> String {
        match self {
            GitRunError::TooLarge => "git status output too large".to_string(),
            GitRunError::Failed(s) => s.clone(),
        }
    }
}

/// Run `git` in `repo` with non-interactive, lock-free read defaults matching `worker/main.mjs`.
pub fn run_git_bytes(
    repo: &Path,
    args: &[&str],
    max_bytes: Option<usize>,
) -> Result<Vec<u8>, GitRunError> {
    for attempt in 0..5u64 {
        match run_git_once(repo, args, max_bytes) {
            Ok(out) => return Ok(out),
            Err(GitRunError::Failed(msg))
                if attempt < 4
                    && (msg.contains("index.lock': File exists")
                        || (msg.contains("Unable to create '") && msg.contains(".lock'"))) =>
            {
                thread::sleep(Duration::from_millis(250 * (attempt + 1)));
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

fn run_git_once(
    repo: &Path,
    args: &[&str],
    max_bytes: Option<usize>,
) -> Result<Vec<u8>, GitRunError> {
    let mut cmd = Command::new("git");
    cmd.current_dir(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| GitRunError::Failed(format!("failed to spawn git: {e}")))?;

    let mut stdout_pipe = child
        .stdout
        .take()
        .ok_or_else(|| GitRunError::Failed("missing git stdout pipe".to_string()))?;
    let mut stderr_pipe = child
        .stderr
        .take()
        .ok_or_else(|| GitRunError::Failed("missing git stderr pipe".to_string()))?;

    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf);
        buf
    });

    let mut out = Vec::new();
    let mut too_large = false;
    if let Some(limit) = max_bytes {
        let mut chunk = [0u8; 16384];
        loop {
            match stdout_pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    if out.len() + n > limit {
                        too_large = true;
                        let _ = child.kill();
                        break;
                    }
                    out.extend_from_slice(&chunk[..n]);
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = err_handle.join();
                    return Err(GitRunError::Failed(format!("read git stdout failed: {e}")));
                }
            }
        }
    } else if let Err(e) = stdout_pipe.read_to_end(&mut out) {
        let _ = child.kill();
        let _ = child.wait();
        let _ = err_handle.join();
        return Err(GitRunError::Failed(format!("read git stdout failed: {e}")));
    }

    let status = child
        .wait()
        .map_err(|e| GitRunError::Failed(format!("wait git failed: {e}")))?;
    let stderr_bytes = err_handle.join().unwrap_or_default();

    if too_large {
        return Err(GitRunError::TooLarge);
    }

    if status.success() {
        Ok(out)
    } else {
        let err_str = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        let out_str = String::from_utf8_lossy(&out).trim().to_string();
        let msg = if !err_str.is_empty() {
            err_str
        } else if !out_str.is_empty() {
            out_str
        } else {
            format!(
                "git {} failed (exit {:?})",
                args.first().copied().unwrap_or(""),
                status.code()
            )
        };
        Err(GitRunError::Failed(msg))
    }
}

/// Resolve `(git_dir, toplevel)` via `git rev-parse --git-dir --show-toplevel`,
/// matching `worker/main.mjs::paths(repo)`.
pub fn resolve_git_paths(repo: &Path) -> Result<(PathBuf, String), GitRunError> {
    let raw = run_git_bytes(
        repo,
        &["rev-parse", "--git-dir", "--show-toplevel"],
        Some(64 * 1024),
    )?;
    let s = String::from_utf8_lossy(&raw);
    let mut lines = s.trim().split('\n').map(|l| l.trim_end_matches('\r'));
    let d = lines.next().unwrap_or(".git");
    let top = lines
        .next()
        .filter(|t| !t.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| repo.to_string_lossy().into_owned());
    let dp = Path::new(d);
    let git_dir = if dp.is_absolute() {
        resolve_path(d)
    } else {
        resolve_path(&repo.join(dp).to_string_lossy())
    };
    Ok((git_dir, top))
}

/// Direct filesystem read of `.git` operation marks (zero subprocesses),
/// matching `worker/main.mjs::gitDirMarks` + `stateOf` + `bisect`.
pub fn read_git_dir_marks(git_dir: &Path) -> (Option<&'static str>, bool) {
    let mut has_rebase = false;
    let mut has_merge = false;
    let mut has_cherry_pick = false;
    let mut has_revert = false;
    let mut has_bisect = false;

    if let Ok(entries) = fs::read_dir(git_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            match name.to_str() {
                Some("rebase-merge") | Some("rebase-apply") => has_rebase = true,
                Some("MERGE_HEAD") => has_merge = true,
                Some("CHERRY_PICK_HEAD") => has_cherry_pick = true,
                Some("REVERT_HEAD") => has_revert = true,
                Some("BISECT_LOG") => has_bisect = true,
                _ => {}
            }
        }
    }

    let state = if has_rebase {
        Some("rebase")
    } else if has_merge {
        Some("merge")
    } else if has_cherry_pick {
        Some("cherry-pick")
    } else if has_revert {
        Some("revert")
    } else {
        None
    };

    (state, has_bisect)
}

/// Full local repository snapshot combining parallel `git status`, `git rev-parse`,
/// `git for-each-ref` SHA-1 fingerprint, and `.git/` operation marks in one call.
pub fn repo_snapshot(repo_str: &str, untracked: &str) -> Result<JsonValue, String> {
    let repo = Path::new(repo_str);
    let initial_mode = if untracked == "normal" {
        "normal"
    } else {
        "all"
    };
    let mode_flag = format!("--untracked-files={initial_mode}");

    let (status_res, paths_res, refs_res) = thread::scope(|s| {
        let t_status = s.spawn(|| {
            run_git_bytes(
                repo,
                &[
                    "status",
                    "--porcelain=v2",
                    "--branch",
                    "--show-stash",
                    "-z",
                    &mode_flag,
                ],
                Some(GIT_MAX_BYTES),
            )
        });
        let t_paths = s.spawn(|| resolve_git_paths(repo));
        let t_refs = s.spawn(|| {
            run_git_bytes(
                repo,
                &["for-each-ref", "--format=%(objectname) %(refname)"],
                Some(GIT_MAX_BYTES),
            )
        });
        (
            t_status
                .join()
                .unwrap_or_else(|_| Err(GitRunError::Failed("status thread panicked".to_string()))),
            t_paths
                .join()
                .unwrap_or_else(|_| Err(GitRunError::Failed("paths thread panicked".to_string()))),
            t_refs
                .join()
                .unwrap_or_else(|_| Err(GitRunError::Failed("refs thread panicked".to_string()))),
        )
    });

    let (git_dir, toplevel) = paths_res.map_err(|e| e.message())?;
    let (state, bisect) = read_git_dir_marks(&git_dir);
    let refs_sig = match refs_res {
        Ok(bytes) => sha1_hex(&bytes),
        Err(_) => String::new(),
    };

    let mut parsed = match status_res {
        Ok(bytes) => {
            let raw = String::from_utf8_lossy(&bytes);
            Some(parse_status_detailed(&raw))
        }
        Err(GitRunError::TooLarge) => None,
        Err(e) => return Err(e.message()),
    };

    let needs_normal = match &parsed {
        None => true,
        Some(st) => st.files.len() > STATUS_MAX && initial_mode != "normal",
    };

    if needs_normal {
        let bytes = run_git_bytes(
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
        )
        .map_err(|e| e.message())?;
        let raw = String::from_utf8_lossy(&bytes);
        parsed = Some(parse_status_detailed(&raw));
    }

    let mut st = parsed.ok_or_else(|| "failed to parse git status".to_string())?;
    let files_total = st.files.len();
    if files_total > STATUS_MAX {
        st.files.sort_by_key(|f| {
            if f.conflict {
                -2i8
            } else if f.untracked {
                1i8
            } else {
                0i8
            }
        });
        st.files.truncate(STATUS_MAX);
    }

    Ok(JsonValue::Object(vec![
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
        ("filesTotal".to_string(), JsonValue::Int(files_total as i64)),
        ("stashCount".to_string(), JsonValue::Int(st.stash_count)),
        (
            "state".to_string(),
            state
                .map(|v| JsonValue::Str(v.to_string()))
                .unwrap_or(JsonValue::Null),
        ),
        ("bisect".to_string(), JsonValue::Bool(bisect)),
        (
            "gitDir".to_string(),
            JsonValue::Str(git_dir.to_string_lossy().into_owned()),
        ),
        ("toplevel".to_string(), JsonValue::Str(toplevel)),
        ("refsSig".to_string(), JsonValue::Str(refs_sig)),
    ]))
}

pub fn run_repo_snapshot(args: &[String]) {
    let mut untracked = "all";
    let mut repo: Option<&str> = None;
    for arg in args {
        if let Some(v) = arg.strip_prefix("--untracked=") {
            untracked = v;
        } else if repo.is_none() {
            repo = Some(arg.as_str());
        }
    }
    let Some(repo_path) = repo else {
        eprintln!("Usage: gitgo-native repo-snapshot [--untracked=all|normal] <repo>");
        std::process::exit(2);
    };
    match repo_snapshot(repo_path, untracked) {
        Ok(val) => println!("{}", val.to_json_string(false)),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
