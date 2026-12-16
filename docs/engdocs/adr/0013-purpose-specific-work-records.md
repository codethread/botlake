# 13. Work records results by purpose, not in generic notes

Status: accepted 15 December 2026.

## Context

[ADR 4](0004-typed-work.md) kept Notes as the one prose field for findings and results. Agents then wrote anything there, and prompts grew rules about what to put in notes and when.

## Decision

Retire the generic note writers: Work's `--notes`, `bl node note` and `Graph.note`; Diary and Chat write their own records. Findings belong to an exploration (`--findings`), rationale to a review's assessment (`--rationale`), and evidence to an implementation's delivery and criterion resolutions. Existing `work/notes` values and note nodes stay unmodified and are read with `work show --show-history`, with no migration.

## Why

Each fact has one home that its purpose defines, so agents need no prose rules about notes. Old text survives without being read as a decision.

| Rejected | Reason |
| --- | --- |
| A shared outcome field | It brings generic notes back under a new name. |
| Reusing `work/notes` for findings | Old text of unknown meaning would read as findings. |
| Moving exploration text into findings at startup | A migration guesses meaning and rewrites data for no reader. |

## Consequences

Clients that wrote or read notes break with no alias. Old text is history only. The retirement covers the named writers; raw Batteries node and edge mutations stay general, with no guard and no byte-level guarantee for arbitrary writes.
