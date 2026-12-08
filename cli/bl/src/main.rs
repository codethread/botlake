mod args;
mod output;

use anyhow::{Context as _, Result, bail, ensure};
use args::Flags;
use botlake_context as context;
use output::View;
use serde::Serialize;
use serde_json::value::RawValue;
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    process::ExitCode,
};

const VERSION: &str = include_str!("../../internal/app/VERSION");
const BUILD_ID: &str = git_version::git_version!(
    args = ["--always", "--abbrev=40", "--exclude=*"],
    fallback = "development"
);
const PROTOCOL: u8 = 1;
const USAGE: &str = include_str!("usage.txt");
const ZSH_COMPLETION: &str = include_str!("completions.zsh");

fn main() -> ExitCode {
    let mut view = View::default();
    match run(&mut view) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            output::failure(&error, view.json);
            ExitCode::FAILURE
        }
    }
}

fn run(view: &mut View) -> Result<()> {
    let mut args = env::args_os()
        .skip(1)
        .map(|s| s.to_string_lossy().into_owned());
    let (flags, name) = Flags::parse(&mut args, &mut view.json)?;
    let force_json = view.json;
    let identity = flags.identity.as_deref().map(str::trim);
    ensure!(identity != Some(""), "--identity must not be blank");
    if flags.version {
        writeln!(
            io::stdout().lock(),
            "{}",
            serde_json::json!({"cli_version": VERSION.trim(), "cli_build_id": BUILD_ID, "protocol_version": PROTOCOL})
        )?;
        return Ok(());
    }
    if let Some(shell) = flags.completions {
        ensure!(
            shell == "zsh",
            "unsupported shell {shell:?}; bl completes zsh only"
        );
        io::stdout().lock().write_all(ZSH_COMPLETION.as_bytes())?;
        return Ok(());
    }
    let Some(name) = name else {
        let mut stdout = io::stdout().lock();
        if force_json {
            serde_json::to_writer(&mut stdout, USAGE)?;
            writeln!(stdout)?;
        } else {
            stdout.write_all(USAGE.as_bytes())?;
        }
        return Ok(());
    };
    ensure!(
        !flags.help,
        "--help must follow the operation: bl {name} --help"
    );
    if let Some(mode) = env::var_os("BL_ERROR_FORMAT") {
        ensure!(
            matches!(mode.to_str(), Some("" | "plain" | "pretty" | "json")),
            "BL_ERROR_FORMAT must be plain, pretty or json"
        );
    }

    let mut argv: Vec<_> = args.collect();
    if matches!(name.as_str(), "help" | "about" | "prime" | "schema") {
        if argv.first().is_some_and(|a| a == "--json") {
            view.json = true;
            argv.remove(0);
        }
        view.tier = Some(name.clone());
        view.path = argv.clone();
    } else if argv.last().is_some_and(|a| a == "-h" || a == "--help") {
        view.tier = Some("help".into());
        view.path.push(name.clone());
        view.path.extend_from_slice(&argv[..argv.len() - 1]);
    }
    ensure!(
        flags.input.is_none() || (argv.is_empty() && !flags.stdin && flags.payloads.is_empty()),
        "--input cannot be combined with operation arguments or named payloads"
    );
    let timeout_ms = flags
        .timeout
        .as_deref()
        .map(context::timeout_ms)
        .transpose()?;
    let ctx = context::resolve(&flags.cwd, &flags.workspace, &flags.worktree, &flags.common)?;
    let payloads = load_payloads(&flags)?;
    let has_input = flags.input.is_some();
    let arguments = match flags.input {
        Some(source) => Arguments::Input(read_input(source)?),
        None => {
            for arg in &mut argv {
                expand_file_argument(arg)?;
            }
            Arguments::Argv(argv)
        }
    };
    let is_tty = io::stdout().is_terminal();
    let payload = Payload {
        name,
        arguments,
        payloads,
        cwd: &ctx.cwd,
        env: env::vars_os()
            .map(|(k, v)| {
                (
                    k.to_string_lossy().into_owned(),
                    v.to_string_lossy().into_owned(),
                )
            })
            .collect(),
        is_tty,
        tty_col: is_tty.then(output::terminal_width),
        identity,
        timeout_ms,
        output_format: force_json.then_some("json"),
        worktree_root: &ctx.worktree,
        git_common_dir: &ctx.common,
    };
    let id = if flags.dry_run {
        "<dry-run>".into()
    } else {
        uuid::Uuid::new_v4().to_string()
    };
    let request = Request {
        protocol_version: PROTOCOL,
        request_id: &id,
        operation: "invoke",
        workspace: &ctx.workspace,
        cwd: &ctx.cwd,
        payload,
    };
    let mut bytes = serde_json::to_vec(&request)?;
    // RawValue preserves the input spelling. Literal CR/LF in valid JSON can
    // only be whitespace outside strings; keep pretty JSON within one frame.
    if has_input {
        bytes.retain(|b| !matches!(b, b'\r' | b'\n'));
    }
    bytes.push(b'\n');
    if flags.dry_run {
        io::stdout().lock().write_all(&bytes)?;
        return Ok(());
    }

    let home = match env::var_os("BL_HOME").filter(|h| !h.is_empty()) {
        Some(path) => PathBuf::from(path),
        None => PathBuf::from(
            env::var_os("HOME")
                .filter(|h| !h.is_empty())
                .context("set BL_HOME or HOME to locate the Botlake socket")?,
        )
        .join(".botlake"),
    };
    output::relay(&home.join("botlake.sock"), &bytes, &id, view)
}

#[derive(Serialize)]
struct Request<'a> {
    protocol_version: u8,
    request_id: &'a str,
    operation: &'static str,
    workspace: &'a str,
    cwd: &'a str,
    payload: Payload<'a>,
}

#[derive(Serialize)]
struct Payload<'a> {
    name: String,
    #[serde(flatten)]
    arguments: Arguments,
    payloads: BTreeMap<String, String>,
    cwd: &'a str,
    env: BTreeMap<String, String>,
    is_tty: bool,
    tty_col: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    timeout_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_format: Option<&'static str>,
    #[serde(skip_serializing_if = "str::is_empty")]
    worktree_root: &'a str,
    #[serde(skip_serializing_if = "str::is_empty")]
    git_common_dir: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Arguments {
    Argv(Vec<String>),
    Input(Box<RawValue>),
}

fn read_input(source: String) -> Result<Box<RawValue>> {
    let text = if source == "-" {
        io::read_to_string(io::stdin().lock())?
    } else if let Some(path) = source.strip_prefix('@') {
        fs::read_to_string(path).with_context(|| format!("read input {path}"))?
    } else {
        source
    };
    RawValue::from_string(text).context("--input requires exactly one JSON value")
}

fn load_payloads(flags: &Flags) -> Result<BTreeMap<String, String>> {
    let mut paths = BTreeMap::new();
    for spec in &flags.payloads {
        let Some((name, path)) = spec
            .split_once('=')
            .filter(|(k, v)| !k.trim().is_empty() && !v.is_empty())
        else {
            bail!("malformed --payload {spec:?}: expected name=path");
        };
        ensure!(
            !(flags.stdin && name == "stdin") && paths.insert(name, path).is_none(),
            "duplicate payload slot: {name}"
        );
    }
    let mut payloads = BTreeMap::new();
    for (name, path) in paths {
        let bytes = fs::read(path).with_context(|| format!("read payload {name} from {path}"))?;
        payloads.insert(
            name.to_owned(),
            String::from_utf8_lossy(&bytes).into_owned(),
        );
    }
    if flags.stdin {
        let mut bytes = Vec::new();
        io::stdin().lock().read_to_end(&mut bytes)?;
        payloads.insert("stdin".into(), String::from_utf8_lossy(&bytes).into_owned());
    }
    Ok(payloads)
}

fn expand_file_argument(arg: &mut String) -> Result<()> {
    let offset = if arg.starts_with('-') {
        arg.find('=').map_or(0, |i| i + 1)
    } else {
        0
    };
    if let Some(file) = arg[offset..].strip_prefix('@') {
        let path = context::caller_absolute(Path::new(file))?;
        arg.replace_range(offset + 1.., &path.to_string_lossy());
    }
    Ok(())
}
