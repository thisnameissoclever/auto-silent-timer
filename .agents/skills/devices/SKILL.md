---
name: devices
description: Check, reserve, and release shared Android emulator and physical test device ownership before device work or when asked who holds hardware.
---

# Shared test hardware

Read `docs/device-testing.md` before device work. Personal phones (Pixel 10 Pro Fold and Pixel 11 Pro Fold) remain permanently read-only.

1. Run `node scripts/dev-devices.mjs status --json` to read live socket state, the shared STFUAI ownership registry (`stfuai-live-testing-owner.json`), and `~/.stfuai/emulator-launch-blockers.txt`. This does not claim hardware.
2. Compare `reality` with `record`. A running emulator with no owner is unavailable, not free. Leave it untouched until its user finishes and shuts it down. Do not clear a record, switch ports, or bypass ownership.
3. Treat a human statement that a device is in use as authoritative even when the registry is empty, expired, or marked ended. An indeterminate probe is not proof of shutdown.
4. Before starting an emulator, verify `blockers` is empty. If a listed process is running, do not launch an emulator or heavy Gradle build; recheck every 30 minutes.
5. Reserve before use:
   - In Claude Code and Codex, repository hooks claim classified shell commands automatically. Confirm the claim with `status --json`.
   - In clients without repo hooks (Antigravity, Cursor, or MCP tools such as `device_open`), run `node scripts/dev-devices.mjs claim --resource emulator --holder <session-id> --starting --purpose "<summary>"`, then run `claim` again without `--starting` once booted.
6. Before any state-changing ADB command, verify the target serial with `node scripts/assert-adb-target.js --serial <serial> --operation mutable-test-target`, and pin every ADB command to `-s <serial>`.
7. When finished, shut down only the exact owned emulator, confirm `reality.emulator.running` is `false`, release with `node scripts/dev-devices.mjs release --resource emulator --holder <recorded-session-id>`, and confirm `npm run devices` prints `owner unclaimed`. Never release another conversation's claim without explicit authorization.
