# Auto Silent Timer Agent Rules

## Before changing files

1. Read [docs/lessons-learned.md](docs/lessons-learned.md) for past mistakes and permission rules.
2. Before any emulator or device command, read [docs/device-testing.md](docs/device-testing.md) and run `npm run devices`.

## Shared emulator and device ownership

This repository shares the host-wide test-hardware reservation file (`stfuai-live-testing-owner.json`) with STFUAI-Podcasts-Mobile. Only one conversation across both repositories may use an emulator or physical test device at a time.

- **Check first:** Run `npm run devices` (or `node scripts/dev-devices.mjs status --json`). Treat a running emulator with no recorded owner as unavailable, and leave it alone until its user shuts it down.
- **Reserve before use:** Claude Code and Codex hooks in `.claude/settings.json` and `.codex/hooks.json` claim classified shell commands automatically. In clients without those hooks (such as Antigravity, Cursor, or MCP tools like `device_open`), run `node scripts/dev-devices.mjs claim --resource emulator --holder <session-id> --starting --purpose "<summary>"` before booting, then re-run `claim` without `--starting` once running.
- **Shut down before releasing, always:** When finished, shut down only the exact owned emulator, confirm `npm run devices` reports `not running`, run `node scripts/dev-devices.mjs release --resource emulator --holder <session-id>`, and confirm `owner unclaimed`. Leave an emulator open only when Tim explicitly needs to inspect something on screen, state what to inspect, and keep the claim.
- **Never release another conversation's claim** without explicit authorization.
- **Honor listed blockers:** Do not launch an emulator or heavy Gradle build while a process listed in `~/.stfuai/emulator-launch-blockers.txt` runs. Check again every 30 minutes.
- **Emulator hygiene:** Reuse existing AVDs before creating new ones, set `hw.keyboard=yes` in `config.ini`, keep a visible window (never pass `-no-window`), and delete any throwaway AVD you create before finishing.

## Personal phones are read-only

Tim's Pixel 10 Pro Fold and Pixel 11 Pro Fold are permanently read-only through every tool and connection. Before any state-changing ADB command, run `node scripts/assert-adb-target.js --serial <serial> --operation mutable-test-target` and pin every subsequent ADB command to that exact `-s <serial>`.

## Repository rules

- Do not remove or replace an existing manifest permission in `app/src/main/AndroidManifest.xml` without owner approval and a verified requirement.
- Write American English everywhere (code, comments, tests, documentation, UI copy, and commit messages).
- Never use em dashes (U+2014) or en dashes (U+2013), including encoded forms. Use a spaced hyphen (` - `) or semicolon.
- Run `npm run test`, `npm run lint`, `npm run build-local-apk`, `npm run test:crypto-env`, and `npm run test:devices` for changes affecting those areas.
- Never add `Co-Authored-By:` trailers or AI attribution to commits, pull requests, or docs unless Tim explicitly asks.
