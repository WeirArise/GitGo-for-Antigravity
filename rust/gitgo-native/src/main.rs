#![forbid(unsafe_code)]

mod daemon;
mod json;
mod overview;
mod parsers;
mod scan;
mod sha1;
mod snapshot;
mod status;
mod sync;

use std::env;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("daemon") => daemon::run_daemon(),
        Some("sync-workspace") => sync::run_sync_workspace(),
        Some("scan-repos") => scan::run_scan_repos(&args[1..]),
        Some("parse-status") => status::run_parse_status(),
        Some("parse-log") => parsers::run_parse_log(),
        Some("parse-blame") => parsers::run_parse_blame(&args[1..]),
        Some("repo-snapshot") => snapshot::run_repo_snapshot(&args[1..]),
        Some("repos-summary") => overview::run_repos_summary(&args[1..]),
        Some("--version") | Some("-V") | Some("version") => {
            println!(
                "gitgo-native {} ({}-{})",
                env!("CARGO_PKG_VERSION"),
                env::consts::OS,
                env::consts::ARCH
            );
        }
        _ => {
            eprintln!(
                "Usage: gitgo-native <daemon|sync-workspace|scan-repos|parse-status|parse-log|parse-blame|repo-snapshot|repos-summary|--version>"
            );
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn json_roundtrip_unicode_and_escapes() {
        let src = r#"{"cwd":"/Users/example/中文项目/demo-app","ok":true,"n":42,"arr":["a\"b","c\\d","\u4e2d\u6587"]}"#;
        let parsed = json::parse_json(src).expect("parse json");
        assert_eq!(
            parsed.get("cwd").and_then(json::JsonValue::as_str),
            Some("/Users/example/中文项目/demo-app")
        );
        let arr = parsed
            .get("arr")
            .and_then(json::JsonValue::as_array)
            .unwrap();
        assert_eq!(arr[0].as_str(), Some("a\"b"));
        assert_eq!(arr[1].as_str(), Some("c\\d"));
        assert_eq!(arr[2].as_str(), Some("中文"));
    }

    #[test]
    fn ephemeral_filter_blocks_tmp() {
        assert!(sync::is_ephemeral_or_plugin_dir(Path::new("/tmp")));
        assert!(sync::is_ephemeral_or_plugin_dir(Path::new(
            "/private/tmp/foo"
        )));
        assert!(sync::is_ephemeral_or_plugin_dir(Path::new(
            "/private/var/folders/aa/example0000000000000000000000gn/T"
        )));
        assert!(!sync::is_ephemeral_or_plugin_dir(Path::new(
            "/Users/alice/projects/my-app"
        )));
    }

    #[test]
    fn parse_status_matches_porcelain_v2() {
        let raw = concat!(
            "# branch.oid 5e668d6111111111111111111111111111111111\0",
            "# branch.head main\0",
            "# branch.upstream origin/main\0",
            "# branch.ab +3 -1\0",
            "# stash 2\0",
            "1 M. N... 100644 100644 100644 aaaa bbbb src/with space.rs\0",
            "2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.rs\0old name.rs\0",
            "u UU N... 100644 100644 100644 100644 a b c conflict.rs\0",
            "? untracked file.txt\0"
        );
        let detailed = status::parse_status_detailed(raw);
        assert_eq!(detailed.stash_count, 2);
        let st = status::parse_status(raw);
        assert_eq!(
            st.get("branch").and_then(json::JsonValue::as_str),
            Some("main")
        );
        assert_eq!(st.get("ahead").and_then(json::JsonValue::as_i64), Some(3));
        assert_eq!(st.get("behind").and_then(json::JsonValue::as_i64), Some(1));
        let files = st.get("files").and_then(json::JsonValue::as_array).unwrap();
        assert_eq!(files.len(), 4);
        assert_eq!(
            files[0].get("path").and_then(json::JsonValue::as_str),
            Some("src/with space.rs")
        );
        assert_eq!(
            files[1].get("path").and_then(json::JsonValue::as_str),
            Some("new name.rs")
        );
        assert_eq!(
            files[1].get("orig").and_then(json::JsonValue::as_str),
            Some("old name.rs")
        );
        assert_eq!(files[2].get("conflict"), Some(&json::JsonValue::Bool(true)));
        assert_eq!(
            files[3].get("untracked"),
            Some(&json::JsonValue::Bool(true))
        );
    }

    #[test]
    fn parse_log_matches_git_format() {
        let raw = concat!(
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1f",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb cccccccccccccccccccccccccccccccccccccccc\x1f",
            "Alice\x1falice@example.com\x1f1710000123\x1f",
            "HEAD -> main, tag: v1.0.0\x1f",
            "feat: merge \"rust\"加速\x1e\n",
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1f\x1fBob\x1fbob@example.com\x1f1710000000\x1f\x1finit\x1e"
        );
        let arr = parsers::parse_log(raw);
        let items = arr.as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(
            items[0]
                .get("parents")
                .and_then(json::JsonValue::as_array)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            items[0].get("time").and_then(json::JsonValue::as_i64),
            Some(1_710_000_123)
        );
        assert_eq!(
            items[0]
                .get("refs")
                .and_then(json::JsonValue::as_array)
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            items[1]
                .get("parents")
                .and_then(json::JsonValue::as_array)
                .unwrap()
                .len(),
            0
        );
    }

    #[test]
    fn parse_blame_matches_porcelain_and_caps_lines() {
        let raw = concat!(
            "0123456789abcdef0123456789abcdef01234567 1 1 2\n",
            "author Alice\n",
            "author-time 1700000000\n",
            "summary initial commit\n",
            "boundary\n",
            "filename src/a.rs\n",
            "\tfn main() {}\n",
            "0123456789abcdef0123456789abcdef01234567 2 2\n",
            "\t// second line\n"
        );
        let out = parsers::parse_blame(raw, 1);
        let lines = out
            .get("lines")
            .and_then(json::JsonValue::as_array)
            .unwrap();
        assert_eq!(lines.len(), 1);
        assert_eq!(
            lines[0].get("t").and_then(json::JsonValue::as_str),
            Some("fn main() {}")
        );
        let commits = out.get("commits").unwrap();
        let c = commits
            .get("0123456789abcdef0123456789abcdef01234567")
            .unwrap();
        assert_eq!(
            c.get("author").and_then(json::JsonValue::as_str),
            Some("Alice")
        );
        assert_eq!(
            c.get("time").and_then(json::JsonValue::as_i64),
            Some(1_700_000_000)
        );
        assert_eq!(
            c.get("summary").and_then(json::JsonValue::as_str),
            Some("initial commit")
        );
    }

    #[test]
    fn daemon_handles_ping_and_errors() {
        let req = json::parse_json(r#"{"id":7,"op":"ping"}"#).unwrap();
        let resp = daemon::handle_request(&req);
        assert_eq!(resp.get("id").and_then(json::JsonValue::as_i64), Some(7));
        assert_eq!(
            resp.get("ok").and_then(json::JsonValue::as_bool),
            Some(true)
        );

        let bad = json::parse_json(r#"{"id":8,"op":"does-not-exist"}"#).unwrap();
        let err_resp = daemon::handle_request(&bad);
        assert_eq!(
            err_resp.get("ok").and_then(json::JsonValue::as_bool),
            Some(false)
        );
    }
}
