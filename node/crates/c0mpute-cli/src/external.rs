//! External subcommands, the way git and cargo do them: `c0mpute <name> ...`
//! runs a `c0mpute-<name>` program found on PATH when `<name>` is not a
//! built-in command. So another project (Pit Call's `c0mpute call ...`, say)
//! can ship its own binary and have it read as part of the CLI.
//!
//! Built-ins always win, and a name with no such program falls through to the
//! normal parser, so typos still get clap's "did you mean" error. The child
//! gets the remaining arguments unchanged, plus `C0MPUTE_CONFIG` when
//! `--config` was given and `C0MPUTE_DEBUG=1` with `--debug`, and
//! `C0MPUTE_BIN` (this binary) so it can call back in.

use std::ffi::OsString;
use std::path::{Path, PathBuf};

/// Global flags of the top-level parser that come before the subcommand.
const FLAGS_WITH_VALUE: &[&str] = &["--config"];
const FLAGS: &[&str] = &["--debug", "-v", "--versions"];

/// What the command line asks for when it names an external subcommand.
#[derive(Debug, PartialEq, Eq)]
pub struct External {
    pub name: String,
    pub args: Vec<OsString>,
    pub config: Option<OsString>,
    pub debug: bool,
}

/// Split `argv` (program name first) into the subcommand name and the rest,
/// skipping the global flags in front of it. None when there is no
/// subcommand, a flag we do not know comes first, or the name is not a plain
/// word (`-x`, paths, empty).
pub fn parse(argv: &[OsString]) -> Option<External> {
    let mut config = None;
    let mut debug = false;
    let mut i = 1;
    while i < argv.len() {
        let a = argv[i].to_str()?;
        if FLAGS_WITH_VALUE.contains(&a) {
            config = Some(argv.get(i + 1)?.clone());
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--config=") {
            config = Some(OsString::from(v));
            i += 1;
            continue;
        }
        if FLAGS.contains(&a) {
            debug |= a == "--debug";
            i += 1;
            continue;
        }
        break;
    }
    let name = argv.get(i)?.to_str()?;
    let plain = !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('-')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if !plain {
        return None;
    }
    Some(External {
        name: name.to_string(),
        args: argv[i + 1..].to_vec(),
        config,
        debug,
    })
}

/// `c0mpute-<name>` on `path` (a PATH value), if it is an executable file.
pub fn find(name: &str, path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    let file = format!("c0mpute-{name}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(path?)
        .filter(|d| !d.as_os_str().is_empty())
        .map(|d| d.join(&file))
        .find(|p| executable(p))
}

fn executable(p: &Path) -> bool {
    let Ok(m) = std::fs::metadata(p) else {
        return false;
    };
    if !m.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        m.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// When argv names an external subcommand that exists, run it in place of
/// this process (exec on Unix) and never return; otherwise return so the
/// normal parser runs. `builtin` says whether a name is one of ours.
pub fn dispatch(builtin: impl Fn(&str) -> bool) {
    let argv: Vec<OsString> = std::env::args_os().collect();
    let Some(ext) = parse(&argv) else {
        return;
    };
    // PATH first (a few stats): the built-in list is only built when a
    // `c0mpute-<name>` program exists at all.
    let Some(prog) = find(&ext.name, std::env::var_os("PATH").as_deref()) else {
        return;
    };
    if builtin(&ext.name) {
        return;
    }
    let mut cmd = std::process::Command::new(&prog);
    cmd.args(&ext.args);
    if let Some(c) = &ext.config {
        cmd.env("C0MPUTE_CONFIG", c);
    }
    if ext.debug {
        cmd.env("C0MPUTE_DEBUG", "1");
    }
    if let Ok(me) = std::env::current_exe() {
        cmd.env("C0MPUTE_BIN", me);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        eprintln!("c0mpute: could not run {}: {err}", prog.display());
        std::process::exit(126);
    }
    #[cfg(not(unix))]
    {
        match cmd.status() {
            Ok(s) => std::process::exit(s.code().unwrap_or(1)),
            Err(e) => {
                eprintln!("c0mpute: could not run {}: {e}", prog.display());
                std::process::exit(126);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(a: &[&str]) -> Vec<OsString> {
        std::iter::once("c0mpute").chain(a.iter().copied()).map(OsString::from).collect()
    }

    #[test]
    fn finds_the_name_after_global_flags() {
        let e = parse(&argv(&["call", "start", "--to", "bob"])).unwrap();
        assert_eq!(e.name, "call");
        assert_eq!(e.args, argv(&["start", "--to", "bob"])[1..].to_vec());
        let e = parse(&argv(&["--debug", "--config", "/x.toml", "call", "-h"])).unwrap();
        assert_eq!((e.name.as_str(), e.debug, e.config), ("call", true, Some(OsString::from("/x.toml"))));
        let e = parse(&argv(&["--config=/y.toml", "call"])).unwrap();
        assert_eq!(e.config, Some(OsString::from("/y.toml")));
        assert!(parse(&argv(&[])).is_none());
        assert!(parse(&argv(&["--help"])).is_none());
        assert!(parse(&argv(&["--config"])).is_none());
        assert!(parse(&argv(&["../evil"])).is_none());
        assert!(parse(&argv(&["a/b"])).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn finds_only_executables_on_path() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let empty = tempfile::tempdir().unwrap();
        let p = d.path().join("c0mpute-call");
        std::fs::write(&p, "#!/bin/sh\n").unwrap();
        let path = std::env::join_paths([empty.path(), d.path()]).unwrap();
        assert_eq!(find("call", Some(path.as_os_str())), None, "not executable yet");
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(find("call", Some(path.as_os_str())), Some(p));
        assert_eq!(find("nope", Some(path.as_os_str())), None);
        assert_eq!(find("call", None), None);
    }
}
