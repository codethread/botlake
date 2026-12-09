use anyhow::{Result, bail, ensure};
use std::env;

#[derive(Default)]
pub struct Flags {
    pub workspace: String,
    pub cwd: String,
    pub worktree: String,
    pub common: String,
    pub timeout: Option<String>,
    pub identity: Option<String>,
    pub input: Option<String>,
    pub payloads: Vec<String>,
    pub stdin: bool,
    pub dry_run: bool,
    pub version: bool,
    pub completions: Option<String>,
    pub help: bool,
}

impl Flags {
    /// Only the prefix belongs to bl. Even identically named flags beyond the
    /// operation are extension arguments and must reach the lake unchanged.
    pub fn parse(
        args: &mut impl Iterator<Item = String>,
        json: &mut bool,
    ) -> Result<(Self, Option<String>)> {
        let mut flags = Self {
            workspace: env::var_os("BL_WORKSPACE")
                .map(|v| v.to_string_lossy().into_owned())
                .unwrap_or_default(),
            ..Self::default()
        };
        while let Some(token) = args.next() {
            if token == "--" {
                return Ok((flags, args.next()));
            }
            if !token.starts_with('-') || token == "-" {
                return Ok((flags, Some(token)));
            }
            let flag = token.strip_prefix("--").unwrap_or(&token[1..]);
            ensure!(!flag.starts_with(['-', '=']), "bad flag syntax: {token}");
            let (name, inline) = flag
                .split_once('=')
                .map_or((flag, None), |(k, v)| (k, Some(v)));
            let mut value = || {
                inline
                    .map(str::to_owned)
                    .or_else(|| args.next())
                    .ok_or_else(|| anyhow::anyhow!("flag needs an argument: -{name}"))
            };
            let enabled = || match inline {
                None | Some("1" | "t" | "T" | "true" | "TRUE" | "True") => Ok(true),
                Some("0" | "f" | "F" | "false" | "FALSE" | "False") => Ok(false),
                Some(v) => bail!("invalid boolean value {v:?} for -{name}"),
            };
            match name {
                "workspace" => flags.workspace = value()?,
                "cwd" => flags.cwd = value()?,
                "worktree-root" => flags.worktree = value()?,
                "git-common-dir" => flags.common = value()?,
                "timeout" => flags.timeout = Some(value()?),
                "identity" => flags.identity = Some(value()?),
                "input" => flags.input = Some(value()?),
                "payload" => flags.payloads.push(value()?),
                "stdin" => flags.stdin = enabled()?,
                "dry-run" => flags.dry_run = enabled()?,
                "version" => flags.version = enabled()?,
                "completions" => flags.completions = Some(value()?),
                "help" | "h" => flags.help = enabled()?,
                "json" => *json = enabled()?,
                _ => bail!("flag provided but not defined: -{name}"),
            }
        }
        Ok((flags, None))
    }
}
