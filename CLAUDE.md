# CLAUDE.md

See [AGENTS.md](AGENTS.md) for all repository rules, including reading [docs/lessons-learned.md](docs/lessons-learned.md) and following [docs/device-testing.md](docs/device-testing.md).

## Shared emulator and device ownership summary

- Check `npm run devices` (or `/devices`) before any emulator or device command. This repository shares `stfuai-live-testing-owner.json` with STFUAI-Podcasts-Mobile.
- Never touch Tim's Pixel 10 Pro Fold or Pixel 11 Pro Fold. Run `node scripts/assert-adb-target.js --serial <serial> --operation mutable-test-target` before any state-changing ADB command.
- Do not launch an emulator or heavy Gradle build while a process listed in `~/.stfuai/emulator-launch-blockers.txt` runs.
- Always shut down the exact owned emulator, confirm `not running`, run `node scripts/dev-devices.mjs release --resource emulator --holder <session-id>`, and confirm `owner unclaimed` when finished.
- Use American English and avoid em dashes (U+2014) and en dashes (U+2013) everywhere.
