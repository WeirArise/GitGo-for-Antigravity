use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::json::{parse_json, JsonValue};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Lexical path resolution matching Node's `path.resolve`.
pub fn resolve_path(input: &str) -> PathBuf {
    let p = Path::new(input);
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(p)
    };
    let mut normalized = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(pref) => normalized.push(pref.as_os_str()),
            Component::RootDir => normalized.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(seg) => normalized.push(seg),
        }
    }
    normalized
}

fn is_under(root: &Path, target: &Path) -> bool {
    target == root || target.starts_with(root)
}

pub fn is_ephemeral_or_plugin_dir(dir: &Path) -> bool {
    let resolved = resolve_path(&dir.to_string_lossy());
    let s = resolved.to_string_lossy();
    if s.is_empty() {
        return true;
    }

    let mut roots: Vec<PathBuf> = vec![
        resolve_path(&env::temp_dir().to_string_lossy()),
        resolve_path("/tmp"),
        resolve_path("/private/tmp"),
    ];
    if let Ok(canon) = fs::canonicalize(env::temp_dir()) {
        roots.push(canon);
    }
    if let Ok(plugin_root) = env::var("PLUGIN_ROOT") {
        if !plugin_root.trim().is_empty() {
            roots.push(resolve_path(plugin_root.trim()));
        }
    }

    for root in &roots {
        if !root.as_os_str().is_empty() && is_under(root, &resolved) {
            return true;
        }
    }

    // macOS per-user temp directory pattern: /var/folders/<xx>/<yy>/T or /private/var/folders/<xx>/<yy>/T
    let normalized_slash = s.replace('\\', "/");
    let without_drive = match normalized_slash.as_bytes() {
        [b'A'..=b'Z' | b'a'..=b'z', b':', b'/', ..] => &normalized_slash[2..],
        _ => normalized_slash.as_str(),
    };
    let trimmed = without_drive
        .strip_prefix("/private")
        .unwrap_or(without_drive);
    if let Some(rest) = trimmed.strip_prefix("/var/folders/") {
        let mut parts = rest.split('/');
        if parts.next().is_some() && parts.next().is_some() && parts.next() == Some("T") {
            return true;
        }
    }

    false
}

fn atomic_write_json(path: &Path, val: &JsonValue) -> io::Result<()> {
    let tmp = PathBuf::from(format!("{}.{}.tmp", path.display(), std::process::id()));
    let content = val.to_json_string(true);
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&tmp)?;
    f.write_all(content.as_bytes())?;
    f.sync_all().ok();
    drop(f);
    fs::rename(&tmp, path)
}

fn read_json_file(path: &Path) -> Option<JsonValue> {
    let raw = fs::read_to_string(path).ok()?;
    parse_json(&raw).ok()
}

pub fn run_sync_workspace() {
    let _ = run_sync_workspace_inner();
    let _ = io::stdout().write_all(b"{}\n");
}

fn run_sync_workspace_inner() -> Result<(), Box<dyn std::error::Error>> {
    if env::var("GIT_CONTROL_INTERNAL_AI").ok().as_deref() == Some("1") {
        return Ok(());
    }

    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    let payload = parse_json(trimmed).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let data_dir = match env::var("PLUGIN_DATA") {
        Ok(v) if !v.trim().is_empty() => PathBuf::from(v),
        _ => match env::var("PLUGIN_ROOT") {
            Ok(v) if !v.trim().is_empty() => PathBuf::from(v).join(".data"),
            _ => env::current_dir()?.join(".data"),
        },
    };
    fs::create_dir_all(&data_dir)?;

    let mut paths: Vec<String> = Vec::new();
    if let Some(arr) = payload.get("workspacePaths").and_then(JsonValue::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    let resolved = resolve_path(t);
                    if !is_ephemeral_or_plugin_dir(&resolved) {
                        let rs = resolved.to_string_lossy().into_owned();
                        if !paths.contains(&rs) {
                            paths.push(rs);
                        }
                    }
                }
            }
        }
    }
    if let Some(cwd) = payload.get("cwd").and_then(JsonValue::as_str) {
        let t = cwd.trim();
        if !t.is_empty() {
            let resolved = resolve_path(t);
            if !is_ephemeral_or_plugin_dir(&resolved) {
                let rs = resolved.to_string_lossy().into_owned();
                if !paths.contains(&rs) {
                    paths.push(rs);
                }
            }
        }
    }

    if paths.is_empty() {
        return Ok(());
    }

    let now = now_ms();
    let conv_id = payload
        .get("conversationId")
        .and_then(JsonValue::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let paths_json: Vec<JsonValue> = paths.iter().cloned().map(JsonValue::Str).collect();

    // 1. active-workspace.json
    let active_val = JsonValue::Object(vec![
        ("at".to_string(), JsonValue::Int(now)),
        (
            "conversationId".to_string(),
            match &conv_id {
                Some(id) => JsonValue::Str(id.clone()),
                None => JsonValue::Null,
            },
        ),
        ("cwd".to_string(), JsonValue::Str(paths[0].clone())),
        (
            "workspacePaths".to_string(),
            JsonValue::Array(paths_json.clone()),
        ),
    ]);
    atomic_write_json(&data_dir.join("active-workspace.json"), &active_val)?;

    // 2. conversation-workspaces.json (up to 120 most recent)
    if let Some(cid) = conv_id {
        let conv_file = data_dir.join("conversation-workspaces.json");
        let mut entries: Vec<(String, i64, JsonValue)> = Vec::new();
        if let Some(prev) = read_json_file(&conv_file) {
            if let Some(obj) = prev.as_object() {
                for (k, v) in obj {
                    if k == &cid {
                        continue;
                    }
                    if v.get("workspacePaths")
                        .and_then(JsonValue::as_array)
                        .is_some()
                    {
                        let at = v.get("at").and_then(JsonValue::as_i64).unwrap_or(0);
                        entries.push((k.clone(), at, v.clone()));
                    }
                }
            }
        }
        let cur_entry = JsonValue::Object(vec![
            ("at".to_string(), JsonValue::Int(now)),
            ("cwd".to_string(), JsonValue::Str(paths[0].clone())),
            ("workspacePaths".to_string(), JsonValue::Array(paths_json)),
        ]);
        entries.push((cid, now, cur_entry));
        entries.sort_by_key(|a| std::cmp::Reverse(a.1));
        entries.truncate(120);
        let conv_obj = JsonValue::Object(entries.into_iter().map(|(k, _, v)| (k, v)).collect());
        atomic_write_json(&conv_file, &conv_obj)?;
    }

    // 3. known-workspaces.json (up to 60 deduplicated)
    let known_file = data_dir.join("known-workspaces.json");
    let mut merged: Vec<String> = paths;
    if let Some(prev) = read_json_file(&known_file) {
        if let Some(arr) = prev.as_array() {
            for item in arr {
                if let Some(p) = item.as_str() {
                    if !is_ephemeral_or_plugin_dir(Path::new(p)) && !merged.iter().any(|x| x == p) {
                        merged.push(p.to_string());
                    }
                }
            }
        }
    }
    merged.truncate(60);
    let known_json = JsonValue::Array(merged.into_iter().map(JsonValue::Str).collect());
    atomic_write_json(&known_file, &known_json)?;

    Ok(())
}
