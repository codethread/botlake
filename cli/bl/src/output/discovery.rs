use super::terminal_width;
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::BTreeMap;
use std::env;
use std::io::{self, Write};

#[derive(Deserialize)]
struct Argument {
    name: Option<String>,
    short: Option<String>,
    #[serde(rename = "type")]
    kind: String,
    description: Option<String>,
    #[serde(default)]
    required: bool,
    #[serde(default)]
    multiple: bool,
}

impl Argument {
    fn description(&self) -> String {
        let mut text = self.kind.clone();
        if self.required {
            text.push_str(", required");
        }
        if self.multiple {
            text.push_str(", repeatable");
        }
        if let Some(description) = self.description.as_deref().filter(|s| !s.is_empty()) {
            text.push_str(". ");
            text.push_str(description);
        }
        text
    }
}

#[derive(Deserialize)]
struct Command {
    description: String,
    #[serde(default)]
    flags: BTreeMap<String, Argument>,
    #[serde(default)]
    positionals: Vec<Argument>,
    #[serde(default)]
    commands: BTreeMap<String, Command>,
    #[serde(default)]
    examples: Vec<String>,
}

#[derive(Deserialize)]
struct Operation {
    name: String,
    path: Vec<String>,
    cli: Option<Command>,
    about: Option<String>,
    primer: Option<String>,
    deadline: Option<String>,
    #[serde(default)]
    stream: bool,
}

pub(super) fn render(
    out: &mut impl Write,
    raw: &RawValue,
    tier: &str,
    path: &[String],
) -> Result<()> {
    let mut operations: Vec<Operation> =
        serde_json::from_str(raw.get()).context("invalid discovery response")?;
    let mut p = Printer {
        out,
        width: terminal_width(),
        color: env::var_os("NO_COLOR").is_none()
            && env::var_os("TERM").as_deref() != Some("dumb".as_ref()),
    };
    match tier {
        "about" | "prime" => {
            for op in operations {
                let name = std::iter::once(op.name)
                    .chain(op.path)
                    .collect::<Vec<_>>()
                    .join(" ");
                p.heading(&format!("bl {name}"))?;
                if let Some(text) = if tier == "about" { op.about } else { op.primer } {
                    p.body(&text, "")?;
                }
            }
        }
        "help" if path.is_empty() => {
            p.heading("Workspace operations")?;
            if operations.is_empty() {
                p.body(
                    "No operations are registered. Select extensions in .botlake/lake.ts.",
                    "  ",
                )?;
            }
            operations.sort_unstable_by(|a, b| a.name.cmp(&b.name));
            for op in operations {
                let cli = op
                    .cli
                    .context("invalid discovery response: missing CLI description")?;
                p.row(&op.name, &cli.description)?;
            }
            p.blank()?;
            p.body("Use bl help OP [SUBCOMMAND...] for syntax, bl prime OP for a runbook, bl about OP for concepts, or bl schema OP for declared JSON schemas.", "")?;
        }
        "help" => {
            let path = path.join(" ");
            for op in operations {
                p.help(&path, op)?;
            }
        }
        _ => bail!("unknown discovery tier: {tier}"),
    }
    Ok(())
}

struct Printer<'a, W> {
    out: &'a mut W,
    width: usize,
    color: bool,
}

impl<W: Write> Printer<'_, W> {
    fn help(&mut self, path: &str, op: Operation) -> Result<()> {
        let cli = op
            .cli
            .context("invalid discovery response: missing CLI description")?;
        let mut usage = format!("bl {path}");
        self.heading(&usage)?;
        self.body(&cli.description, "")?;
        self.blank()?;
        self.heading("Usage")?;
        if !cli.commands.is_empty() {
            usage.push_str(" <subcommand>");
        }
        for arg in &cli.positionals {
            let name = positional_name(arg)?;
            let suffix = if arg.multiple { "..." } else { "" };
            if arg.required {
                usage.push_str(&format!(" <{name}{suffix}>"));
            } else {
                usage.push_str(&format!(" [{name}{suffix}]"));
            }
        }
        if !cli.flags.is_empty() {
            usage.push_str(" [flags]");
        }
        self.body(&usage, "  ")?;

        if !cli.commands.is_empty() {
            self.blank()?;
            self.heading("Subcommands")?;
            for (name, child) in &cli.commands {
                self.row(name, &child.description)?;
            }
        }
        if !cli.positionals.is_empty() {
            self.blank()?;
            self.heading("Arguments")?;
            for arg in &cli.positionals {
                self.row(positional_name(arg)?, &arg.description())?;
            }
        }
        if !cli.flags.is_empty() {
            self.blank()?;
            self.heading("Flags")?;
            for (name, arg) in &cli.flags {
                let mut label = format!("--{name}");
                if let Some(short) = arg.short.as_deref().filter(|s| !s.is_empty()) {
                    label = format!("-{short}, {label}");
                }
                if arg.kind != "boolean" {
                    label.push_str(&format!(" <{}>", arg.kind));
                }
                self.row(&label, &arg.description())?;
            }
        }
        if !cli.examples.is_empty() {
            self.blank()?;
            self.heading("Examples")?;
            for example in &cli.examples {
                self.body(example, "  ")?;
            }
        }
        if op.deadline.as_deref() == Some("unbounded") {
            self.blank()?;
            self.body(
                "No default request deadline. Use --timeout before the operation to impose one.",
                "",
            )?;
        }
        if op.stream {
            self.blank()?;
            self.body("Streaming results use JSONL (one JSON value per line).", "")?;
        }
        if !cli.commands.is_empty() {
            self.blank()?;
            self.body(
                &format!("Use bl help {path} SUBCOMMAND for its arguments."),
                "",
            )?;
        }
        self.blank()?;
        self.body(&format!("Use bl schema {} for declared JSON schemas. Use bl --help for shared input, output and flag conventions.", op.name), "")?;
        Ok(())
    }

    fn blank(&mut self) -> io::Result<()> {
        writeln!(self.out)
    }

    fn heading(&mut self, title: &str) -> io::Result<()> {
        if self.color {
            writeln!(self.out, "\x1b[1;36m{title}\x1b[0m")
        } else {
            writeln!(self.out, "{title}")
        }
    }

    fn body(&mut self, text: &str, indent: &str) -> io::Result<()> {
        let width = self.width.saturating_sub(indent.chars().count()).max(1);
        let mut line = String::new();
        for paragraph in text.split('\n') {
            let mut columns = 0;
            for word in paragraph.split_whitespace() {
                let word_width = word.chars().count();
                if columns > 0 && columns + 1 + word_width > width {
                    writeln!(self.out, "{indent}{line}")?;
                    line.clear();
                    columns = 0;
                }
                if columns > 0 {
                    line.push(' ');
                    columns += 1;
                }
                line.push_str(word);
                columns += word_width;
            }
            writeln!(self.out, "{indent}{line}")?;
            line.clear();
        }
        Ok(())
    }

    fn row(&mut self, label: &str, description: &str) -> io::Result<()> {
        let label_width = (self.width / 3).clamp(12, 28);
        let label_len = label.chars().count();
        if label_len >= label_width || self.width < 45 {
            self.body(label, "  ")?;
            if !description.is_empty() {
                self.body(description, "    ")?;
            }
            return Ok(());
        }

        let indent = " ".repeat(label_width + 4);
        let mut line = format!("  {label:label_width$}  ");
        let mut columns = indent.len();
        for word in description.split_whitespace() {
            let word_width = word.chars().count();
            if columns + word_width > self.width && columns != indent.len() {
                writeln!(self.out, "{}", line.trim_end_matches(' '))?;
                line.clear();
                line.push_str(&indent);
                columns = indent.len();
            }
            line.push_str(word);
            line.push(' ');
            columns += word_width + 1;
        }
        writeln!(self.out, "{}", line.trim_end_matches(' '))
    }
}

fn positional_name(arg: &Argument) -> Result<&str> {
    arg.name
        .as_deref()
        .context("invalid discovery response: missing positional name")
}
