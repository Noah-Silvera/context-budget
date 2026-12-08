# context-budget

Ratcheting byte caps for CLAUDE.md files: a file may not grow past its recorded cap, a shrunk file tightens the cap, and raising a cap needs a reviewable reason.

Context files only ever grow unless something pushes back. This is the pushback: a baseline file lists a byte cap per `CLAUDE.md`; `--check` fails a new or grown file, `--tighten` ratchets caps down after a file shrinks, and `--raise <path> <bytes> --reason "..."` is the one reviewable way to raise a cap.

```
node scripts/context-budget.mjs --check --no-hook --root <repo>
```

Baseline: `<repo>/.rule-toolkit/context-budget.baseline` (lines of `<path> <bytes>`). The ratchet idea (a new finding fails, a fixed one tightens the baseline) is the same for any lint; this plugin ships it for the context-size rule. Needs Node 20+.

## Install

```
/plugin marketplace add Noah-Silvera/context-budget
/plugin install context-budget@context-budget
```

Part of the rule-enforcement toolkit for Claude Code (fail closed, block and never rewrite, ratchet baselines, report a bypass instead of using it). MIT licensed.
