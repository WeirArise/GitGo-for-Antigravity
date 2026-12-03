#![forbid(unsafe_code)]

mod json;
mod scan;
mod status;
mod sync;

use std::env;

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("sync-workspace") => sync::run_sync_workspace(),
        Some("scan-repos") => scan::run_scan_repos(&args[1..]),
        Some("parse-status") => status::run_parse_status(),
        Some("--version") | Some("-V") | Some("version") => {
            println!(
                "gitgo-native {} ({}-{})",
                env!("CARGO_PKG_VERSION"),
                env::consts::OS,
                env::consts::ARCH
            );
        }
        _ => {
            eprintln!("Usage: gitgo-native <sync-workspace|scan-repos|parse-status|--version>");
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
            "1 M. N... 100644 100644 100644 aaaa bbbb src/with space.rs\0",
            "2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.rs\0old name.rs\0",
            "u UU N... 100644 100644 100644 100644 a b c conflict.rs\0",
            "? untracked file.txt\0"
        );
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
}
