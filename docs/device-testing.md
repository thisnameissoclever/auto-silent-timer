# Shared emulator and device testing

Auto Silent Timer shares the machine-wide test-hardware reservation file with STFUAI-Podcasts-Mobile so conversations across both repositories never collide on the same Android emulator or physical test device.

## Contents

- [Shared ownership registry](#shared-ownership-registry)
- [Checking availability](#checking-availability)
- [Reserving and releasing](#reserving-and-releasing)
- [Expiration windows](#expiration-windows)
- [Personal phones are read-only](#personal-phones-are-read-only)
- [Listed-process hold](#listed-process-hold)
- [Emulator hygiene](#emulator-hygiene)
- [What hooks cannot see](#what-hooks-cannot-see)

## Shared ownership registry

The shared reservation file lives at `<os.tmpdir()>/stfuai-live-testing-owner.json`. Override it in tests or isolated environments with `STFUAI_DEVICE_OWNER_FILE`.

All five resource keys (`emulator`, `physical-device`, `metro`, `ios-simulator`, and `ios-device`) plus any unknown keys are preserved when this repository writes the file. Reads and writes use the same lock-directory protocol and raw socket probes (ADB ports `5037`, `ANDROID_ADB_SERVER_PORT`, and `5038`, plus emulator console ports `5554` through `5584`) as STFUAI-Podcasts-Mobile, without spawning an ADB daemon.

## Checking availability

Run `npm run devices` (or `node scripts/dev-devices.mjs status --json` for structured output). Add `--deep` to scan host processes for a wedged emulator whose console stopped answering.

To list raw ADB transports without inspecting reservations, run `npm run devices:adb`.

Interpret status as follows:

- Compare `reality` with `record`. A running emulator with no owner is unavailable, not free. Leave it untouched until its user finishes and shuts it down.
- Treat a human statement that a device is in use as authoritative even when the registry is empty, expired, or marked ended.
- Check `blockers` before starting an emulator or heavy Gradle build.

## Reserving and releasing

In Claude Code and Codex, repository hooks in `.claude/settings.json` and `.codex/hooks.json` claim classified shell commands automatically (`scripts/hooks/require-device-ownership.mjs`), refresh heartbeats and remind once at turn end (`scripts/hooks/remind-device-ownership-on-stop.mjs`), and release confirmed-free resources or mark running ones orphaned at session end (`scripts/hooks/release-device-ownership-on-end.mjs`).

In tools that do not run those repository hooks (such as Antigravity, Cursor, MCP device tools like `device_open`, or a manual shell), reserve explicitly before booting or mutating a device:

```powershell
node scripts/dev-devices.mjs claim --resource emulator --holder <session-id> --starting --purpose "Describe the task"
```

After the emulator finishes booting, run the same `claim` command without `--starting` to record `confirmedRunningAt`.

When finished, always shut down the emulator before releasing the claim:

1. Shut down only the exact owned emulator (`device_close` with `shutdown: true`, or `adb -s <serial> emu kill`).
2. Confirm `npm run devices` reports `emulator` as `not running`.
3. Release the claim: `node scripts/dev-devices.mjs release --resource emulator --holder <session-id>`.
4. Run `npm run devices` again and confirm `owner unclaimed`.

Releasing alone never stops an emulator, and killing an emulator through a hooked shell command before releasing re-claims it if you release first. Leave an emulator running only when Tim explicitly needs to inspect something on screen; say what to inspect and keep the claim while it stays open.

Do not release another conversation's claim without explicit authorization. `--force` is only for legacy records that have no session ID.

## Expiration windows

| Window | Environment override | Meaning |
| --- | --- | --- |
| 30 minutes | `STFUAI_DEVICE_STALE_MINUTES` | Holder heartbeat stopped. |
| 90 minutes | `STFUAI_DEVICE_IDLE_MINUTES` | Holder stopped touching the resource. |
| 20 minutes | `STFUAI_DEVICE_BOOT_WINDOW_MINUTES` | Protects an in-flight launch before probes see it. |
| 120 minutes | `STFUAI_DEVICE_COMMAND_WINDOW_MINUTES` | Bounds an abandoned in-flight command. |

Expired clocks and ended sessions do not authorize taking over a running emulator. Only confirmed shutdown allows the next conversation to claim it.

## Personal phones are read-only

Tim's Pixel 10 Pro Fold and Pixel 11 Pro Fold are permanently read-only. Never install, update, or uninstall apps; clear app data; write or remove files; force-stop apps; reboot, reset, or unlock them; change configuration; or drive UI interactions on them through any tool.

Before any state-changing ADB command, inspect the exact serial with `scripts/assert-adb-target.js`:

```powershell
node scripts/assert-adb-target.js --serial <serial> --operation mutable-test-target
```

Pin every subsequent ADB command to that exact `-s <serial>` value.

## Listed-process hold

While a process listed in `~/.stfuai/emulator-launch-blockers.txt` runs (override with `STFUAI_EMULATOR_BLOCKERS_FILE`), do not start an emulator or launch a heavy Gradle build. Both `scripts/dev-devices.mjs claim --starting` and `scripts/hooks/require-device-ownership.mjs` refuse emulator starts while a listed process is running.

Wait, run light edits and unit checks, and recheck every 30 minutes until the listed process exits.

## Emulator hygiene

- Reuse an existing AVD before creating a new one. List available AVDs with `emulator -list-avds`.
- Give every emulator you create or use keyboard input (`hw.keyboard=yes` in `%USERPROFILE%\.android\avd\<name>.avd\config.ini`) and a visible window. Never pass `-no-window`.
- Delete any throwaway AVD you created for a single task before finishing, after shutting it down, with `avdmanager delete avd -n <name>`.
- For any emulator testing, capture screenshots and inspect the rendered images directly; accessibility-tree output alone is insufficient.

## What hooks cannot see

The repository hooks classify recognized shell commands in Claude Code and Codex. They cannot intercept:

- MCP tools such as `device_open`, `device_close`, or `agent-device` when invoked outside a shell tool.
- Clients that do not load `.claude/settings.json` or `.codex/hooks.json`, such as Antigravity or Cursor.
- Shell functions, aliases, or variables holding a command string built before the line runs.
- Another process started outside the shell tool.

Follow the explicit `claim` and `release` workflow above in those environments.
