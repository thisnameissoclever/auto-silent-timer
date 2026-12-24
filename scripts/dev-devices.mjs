#!/usr/bin/env node
/**
 * Shared emulator and test-device reservation CLI for Auto Silent Timer.
 *
 * Uses the exact same host-wide ownership file as STFUAI-Podcasts-Mobile
 * (<os.tmpdir()>/stfuai-live-testing-owner.json, override STFUAI_DEVICE_OWNER_FILE)
 * and honors ~/.stfuai/emulator-launch-blockers.txt (override
 * STFUAI_EMULATOR_BLOCKERS_FILE), so conversations across both repositories never
 * collide on the same emulator or physical test device.
 *
 * Subcommands:
 *   status [--json] [--deep]
 *   claim --resource <emulator|physical-device> --holder <session-id> [--purpose "<text>"] [--starting] [--json]
 *   release --resource <name> [--holder <session-id-prefix>] [--force]
 *   check --command "<shell command>" | --stdin
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import deviceOwner from './dev-device-owner.js';
import { classifyDeviceCommand } from './hooks/deviceCommandLib.mjs';
import { blockerListPath, nameList, runningBlockers } from './machine-blockers.mjs';

const { RESOURCES, ALL_RESOURCES } = deviceOwner;
const CLAIMABLE_RESOURCES = new Set([RESOURCES.EMULATOR, RESOURCES.PHYSICAL]);

function parseArguments(argv) {
  const options = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) {
      options._.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith('--')) {
      options[key] = true;
      continue;
    }
    options[key] = next;
    index += 1;
  }
  return options;
}

function ageMinutes(iso, nowMs) {
  const parsed = Date.parse(iso || '');
  if (!Number.isFinite(parsed)) return null;
  return Math.round((nowMs - parsed) / 60000);
}

function describeAge(iso, nowMs) {
  const minutes = ageMinutes(iso, nowMs);
  if (minutes === null) return 'unknown';
  if (minutes < 0) return `${iso} (in the future; check the machine clock)`;
  if (minutes < 60) return `${iso} (${minutes}m ago)`;
  return `${iso} (${Math.floor(minutes / 60)}h ${minutes % 60}m ago)`;
}

function currentBranch(cwd) {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    }).trim() || null;
  } catch {
    return null;
  }
}

function readBlockersSafe() {
  try {
    return { blockers: runningBlockers(), error: null };
  } catch (error) {
    return { blockers: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function realityLine(reality, resource) {
  const state = reality[resource];
  if (resource === RESOURCES.METRO) {
    if (state.serving) {
      return `serving on port ${state.port}${state.projectRootId ? ` (project ${state.projectRootId.slice(0, 12)})` : ''}`;
    }
    return state.indeterminate
      ? (state.probed === false
        ? 'unknown (reserved Metro port is not known; no default port was substituted)'
        : `unknown (nothing established whether port ${state.port} is serving)`)
      : `not serving (port ${state.port})`;
  }
  if (!deviceOwner.resourceIsProbed(reality, resource)) {
    const why = resource === RESOURCES.IOS_SIMULATOR
      ? 'simctl is a child process this gate will not spawn'
      : resource === RESOURCES.IOS_DEVICE
        ? 'the Apple device service is not running'
        : 'nothing probes this resource';
    return `unknown (not probed; ${why})`;
  }
  if (!state.running && state.indeterminate) {
    return 'unknown (no probe could establish whether anything is listening)';
  }
  if (!state.running) {
    if (resource === RESOURCES.PHYSICAL) return 'no device attached';
    return resource === RESOURCES.IOS_DEVICE ? 'no iPhone attached' : 'not running';
  }
  const parts = [];
  if (state.serials && state.serials.length) parts.push(state.serials.join(', '));
  if (resource === RESOURCES.IOS_DEVICE && state.connectionTypes && state.connectionTypes.length) {
    parts.push(state.connectionTypes.join(', '));
  }
  if (resource !== RESOURCES.IOS_DEVICE && state.adbPort) parts.push(`adb server ${state.adbPort}`);
  if (resource === RESOURCES.EMULATOR && state.consolePorts && state.consolePorts.length) {
    parts.push(`console ${state.consolePorts.join(', ')}`);
  }
  return resource === RESOURCES.PHYSICAL || resource === RESOURCES.IOS_DEVICE
    ? `attached (${parts.join('; ')})`
    : `running (${parts.join('; ') || 'detected'})`;
}

function buildFindings(reality, record, nowMs, blockers) {
  const notes = [];
  if (blockers.length) {
    notes.push(
      `blocker: ${nameList(blockers)} is running (listed in ${blockerListPath()}). `
      + 'Do not start an emulator or heavy Gradle build until it exits.',
    );
  }
  for (const resource of ALL_RESOURCES) {
    const running = deviceOwner.resourceIsRunning(reality, resource);
    const entry = record.resources[resource];
    const stale = entry ? deviceOwner.isEntryStale(entry, {}) : false;
    const ownerRequired = deviceOwner.runningResourceRequiresOwner(resource, running);

    if (running && !entry && resource !== RESOURCES.PHYSICAL && resource !== RESOURCES.IOS_DEVICE) {
      notes.push(`${resource}: RUNNING but nobody has claimed it. Started outside a guarded command, or by hand.`);
    }
    if (running && entry && entry.orphanedAt) {
      notes.push(
        `${resource}: RUNNING and left behind by session ${entry.sessionId}, which has ended. `
        + (ownerRequired ? 'Other conversations must wait for confirmed shutdown.' : 'Safe to take.'),
      );
    }
    if (running && entry && stale && !entry.orphanedAt) {
      const gone = deviceOwner.staleReasons(entry, {}).conversationGone;
      notes.push(
        `${resource}: RUNNING, claimed by session ${entry.sessionId}, but `
        + (gone
          ? `that conversation has not ended a turn in ${ageMinutes(entry.lastAliveAt || entry.lastSeenAt || entry.claimedAt, nowMs)}m; its heartbeat has lapsed. `
          : `it has not touched this in ${ageMinutes(entry.lastSeenAt, nowMs)}m. `)
        + (ownerRequired ? 'Other conversations must wait for confirmed shutdown.' : 'The claim no longer blocks anyone.'),
      );
    }
    if (!running && entry) {
      let absence = 'nothing answered its probe';
      if (deviceOwner.resourceProvedFree(reality, resource)) absence = 'nothing is running';
      else if (resource === RESOURCES.IOS_DEVICE && !deviceOwner.resourceIsProbed(reality, resource)) {
        absence = 'the Apple device service is not running, so the iPhone cannot be seen';
      } else if (!deviceOwner.resourceIsProbed(reality, resource)) {
        absence = 'nothing probes it, so its state is unknown';
      }
      notes.push(
        `${resource}: claimed by session ${entry.sessionId} but ${absence}. `
        + deviceOwner.describeHold(entry, reality, resource),
      );
    }
  }
  return notes;
}

function deepProcessScan() {
  try {
    if (process.platform === 'win32') {
      const system = process.env.SystemRoot || process.env.SYSTEMROOT || process.env.windir || 'C:\\Windows';
      const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = execFileSync(
        powershell,
        ['-NoProfile', '-NonInteractive', '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name like 'emulator%' or Name like 'qemu-system%'\" | "
          + 'Select-Object ProcessId,Name | ConvertTo-Json -Compress'],
        { encoding: 'utf8', windowsHide: true, timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (!output) return [];
      const parsed = JSON.parse(output);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    const output = execFileSync('ps', ['-axo', 'pid=,comm='], {
      encoding: 'utf8',
      timeout: 15000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!output) return [];
    return output
      .split(/\r?\n/)
      .map((line) => line.trim().match(/^(\d+)\s+(.+)$/))
      .filter((match) => match && /(?:^|\/)(?:emulator|qemu-system)/i.test(match[2]))
      .map((match) => ({ ProcessId: Number(match[1]), Name: match[2].split('/').at(-1) }));
  } catch {
    return [];
  }
}

async function status(options) {
  const record = deviceOwner.readRecord();
  const reality = await deviceOwner.probeRecordedReality(record);
  const nowMs = Date.now();
  const thisWorktree = deviceOwner.worktreeRoot(process.cwd());
  const projectRootId = deviceOwner.metroProjectRootId(thisWorktree);
  const blockerResult = readBlockersSafe();
  const notes = buildFindings(reality, record, nowMs, blockerResult.blockers);
  if (blockerResult.error) {
    notes.push(`blocker check: could not read running processes (${blockerResult.error}).`);
  }
  const deep = options.deep ? deepProcessScan() : null;

  if (options.json) {
    const holderMatch = {};
    for (const resource of ALL_RESOURCES) {
      const entry = record.resources[resource];
      holderMatch[resource] = entry
        ? {
          worktree: entry.worktree,
          worktreeNormalized: deviceOwner.normalizeWorktreePath(entry.worktree),
          branch: entry.branch,
          isThisWorktree: deviceOwner.normalizeWorktreePath(entry.worktree)
            === deviceOwner.normalizeWorktreePath(thisWorktree),
        }
        : null;
    }

    process.stdout.write(`${JSON.stringify({
      generatedAt: new Date(nowMs).toISOString(),
      thisWorktree,
      thisWorktreeNormalized: deviceOwner.normalizeWorktreePath(thisWorktree),
      thisProjectRootId: projectRootId,
      degraded: reality.degraded,
      reality,
      record,
      holderMatch,
      findings: notes,
      deepProcesses: deep,
      blockers: blockerResult.blockers,
    }, null, 2)}\n`);
    return 0;
  }

  const windows = deviceOwner.configuredWindows();
  const lines = ['', 'Shared test hardware on this machine', ''];
  if (blockerResult.blockers.length) {
    lines.push(`  Launch blockers running: ${nameList(blockerResult.blockers)} (${blockerListPath()})`, '');
  }
  for (const resource of ALL_RESOURCES) {
    const entry = record.resources[resource];
    lines.push(`  ${resource}`);
    lines.push(`    reality   ${realityLine(reality, resource)}`);
    if (!entry) {
      lines.push('    owner     unclaimed');
    } else {
      const ended = entry.orphanedAt
        ? (deviceOwner.resourceIsProbed(reality, resource)
          ? (deviceOwner.resourceProvedFree(reality, resource)
            ? ' (ENDED; resource is not running)'
            : deviceOwner.resourceIsRunning(reality, resource) ? ' (ENDED, left it running)' : ' (ENDED; running state is unknown)')
          : ' (ENDED; nothing probes this, so it may have left one running)')
        : '';
      lines.push(`    owner     session ${entry.sessionId || 'unknown'}${ended}`);
      if (entry.worktree) lines.push(`    worktree  ${entry.worktree}`);
      if (entry.branch) lines.push(`    branch    ${entry.branch}`);
      if (entry.purpose) lines.push(`    doing     ${entry.purpose}`);
      lines.push(`    claimed   ${describeAge(entry.claimedAt, nowMs)}`);
      const shutdownRequired = deviceOwner.runningResourceRequiresOwner(
        resource,
        deviceOwner.resourceIsRunning(reality, resource),
      );
      lines.push(`    used      ${describeAge(entry.lastSeenAt, nowMs)} `
        + (shutdownRequired ? '(idle clock does not replace confirmed shutdown)' : `(frees it after ${windows.idleMinutes}m)`));
      lines.push(`    alive     ${describeAge(entry.lastAliveAt || entry.lastSeenAt || entry.claimedAt, nowMs)} `
        + (shutdownRequired ? '(liveness clock does not replace confirmed shutdown)' : `(frees it after ${windows.staleMinutes}m)`));
      if (deviceOwner.hasCommandInFlight(entry, {})) {
        lines.push(`    IN FLIGHT a device command started ${describeAge(entry.commandStartedAt, nowMs)} has not returned yet.`);
      }
    }
    lines.push('');
  }

  if (reality.degraded) {
    lines.push('  WARNING: some probes did not answer, so this picture may be incomplete.', '');
  }
  if (deep) {
    lines.push(deep.length
      ? `  Deep scan: ${deep.map((p) => `${p.Name} (pid ${p.ProcessId})`).join(', ')}`
      : '  Deep scan: no emulator or qemu host processes found.', '');
  }
  if (notes.length) {
    lines.push('  Worth knowing:');
    for (const note of notes) lines.push(`    - ${note}`);
    lines.push('');
  } else {
    lines.push('  Reality and the ownership record agree.', '');
  }

  const claimed = ALL_RESOURCES.filter((resource) => record.resources[resource]);
  if (claimed.length) {
    lines.push('  To hand a resource back:');
    for (const resource of claimed) {
      const holder = record.resources[resource].sessionId;
      const how = holder ? ` --holder ${holder}` : ' --force';
      lines.push(`    node scripts/dev-devices.mjs release --resource ${resource}${how}`);
    }
  } else {
    lines.push('  Nothing is claimed, so there is nothing to hand back.');
  }
  lines.push('');
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

function formatBlockMessage(blocks) {
  const lines = ['Cannot reserve shared test hardware:'];
  for (const block of blocks) {
    const entry = block.entry || {};
    lines.push(`  ${block.resource}: ${block.reason}`);
    if (block.reason === 'unclaimed-running' || (block.reason === 'running-without-matching-owner' && !entry.sessionId)) {
      lines.push('    Running with no recorded owner. Leave it untouched until its user shuts it down.');
      continue;
    }
    if (entry.sessionId) lines.push(`    held by session ${entry.sessionId}`);
    if (entry.worktree) lines.push(`    worktree ${entry.worktree}`);
    if (entry.purpose) lines.push(`    doing ${entry.purpose}`);
  }
  return lines.join('\n');
}

async function claimCommand(options) {
  const resource = typeof options.resource === 'string' ? options.resource : '';
  if (!CLAIMABLE_RESOURCES.has(resource)) {
    process.stderr.write(`Pass --resource with one of: ${[...CLAIMABLE_RESOURCES].join(', ')}\n`);
    return 1;
  }
  const holder = typeof options.holder === 'string' ? options.holder.trim() : '';
  if (holder.length < 8) {
    process.stderr.write('Pass --holder with a session identifier of at least 8 characters.\n');
    return 1;
  }
  const starting = Boolean(options.starting);
  if (resource === RESOURCES.EMULATOR && starting) {
    const { blockers, error } = readBlockersSafe();
    if (error) {
      process.stderr.write(`Refusing emulator start: could not inspect running processes (${error}).\n`);
      return 1;
    }
    if (blockers.length) {
      process.stderr.write(
        `Refusing emulator start while ${nameList(blockers)} is running (listed in ${blockerListPath()}).\n`
        + 'Wait until it exits, then retry.\n',
      );
      return 1;
    }
  }

  const reality = await deviceOwner.probeReality();
  const running = deviceOwner.resourceIsRunning(reality, resource);
  const provedFree = deviceOwner.resourceProvedFree(reality, resource);
  if (!running && !provedFree) {
    process.stderr.write(`Refusing ${resource} claim: its reality probe was indeterminate.\n`);
    return 1;
  }

  const worktree = deviceOwner.worktreeRoot(process.cwd());
  const purpose = typeof options.purpose === 'string' && options.purpose.trim()
    ? options.purpose.trim().slice(0, 160)
    : 'Explicit CLI reservation';
  const identity = {
    sessionId: holder,
    transcriptPath: null,
    worktree,
    branch: currentBranch(worktree),
    purpose,
    matchedBecause: 'Explicit CLI reservation',
  };

  const record = deviceOwner.readRecord();
  const verdict = deviceOwner.decide({ resources: [resource], identity, record, reality });
  if (!verdict.allow) {
    process.stderr.write(`${formatBlockMessage(verdict.blocks)}\n`);
    return 1;
  }

  const observed = {
    emulatorSerials: reality[RESOURCES.EMULATOR].serials,
    physicalSerials: reality[RESOURCES.PHYSICAL].serials,
    iosDeviceSerials: reality[RESOURCES.IOS_DEVICE].serials,
    metroPort: reality[RESOURCES.METRO].port,
  };

  const outcome = deviceOwner.claim([resource], identity, {
    observed,
    running: running ? [resource] : [],
    provedFree: provedFree ? [resource] : [],
    starting: starting ? [resource] : [],
    commandInFlight: false,
    requireOwnedRunning: resource === RESOURCES.EMULATOR,
    requireMatchingWorktree: true,
  });

  if (!outcome.acquired) {
    process.stderr.write('The ownership record was busy; nothing was claimed. Try again.\n');
    return 1;
  }
  if (outcome.lost && outcome.lost.length) {
    process.stderr.write(`${formatBlockMessage(outcome.lost)}\n`);
    return 1;
  }

  const entry = outcome.record.resources[resource];
  if (options.json) {
    process.stdout.write(`${JSON.stringify({ claimed: true, resource, entry }, null, 2)}\n`);
  } else {
    process.stdout.write(`Claimed ${resource} for session ${entry.sessionId} (${running ? 'running' : 'starting/free'}).\n`);
  }
  return 0;
}

async function warnIfStillRunning(resource, capturedRecord) {
  if (resource === RESOURCES.IOS_DEVICE) return;
  const reality = await deviceOwner.probeRecordedReality(capturedRecord);
  if (!deviceOwner.resourceIsProbed(reality, resource)) {
    process.stdout.write(
      `Note: nothing probes ${resource}, so this cannot tell whether one is still booted.\n`
      + 'Releasing the claim does not stop it. If you booted one, shut it down.\n',
    );
    return;
  }
  if (!deviceOwner.resourceIsRunning(reality, resource)) return;
  process.stdout.write(
    `Note: ${resource} is still RUNNING. Releasing the claim does not stop it.\n`
    + 'Shut it down too if nobody needs it.\n',
  );
}

async function release(options) {
  const resource = typeof options.resource === 'string' ? options.resource : '';
  if (!ALL_RESOURCES.includes(resource)) {
    process.stderr.write(`Pass --resource with one of: ${ALL_RESOURCES.join(', ')}\n`);
    return 1;
  }
  const record = deviceOwner.readRecord();
  const entry = record.resources[resource];
  if (!entry) {
    process.stdout.write(`${resource} was already unclaimed. Nothing to do.\n`);
    return 0;
  }
  if (resource === RESOURCES.IOS_DEVICE) {
    process.stdout.write(
      'Note: if WebDriverAgent was started from STFUAI-Podcasts-Mobile, release ios-device there so the automation overlay is stopped.\n',
    );
  }

  if (!entry.sessionId) {
    if (!options.force) {
      process.stderr.write(
        `${resource} is held by a conversation that reported no session id`
        + `${entry.worktree ? ` (worktree ${entry.worktree})` : ''}.\n`
        + `Release it explicitly:\n  node scripts/dev-devices.mjs release --resource ${resource} --force\n`,
      );
      return 1;
    }
    const released = deviceOwner.release([resource], {}, {
      force: true,
      allowActiveDetachedMetroRelease: true,
      expectedEntries: { [resource]: entry },
    });
    if (!released.acquired) {
      process.stderr.write('The ownership record was busy; nothing was released. Try again.\n');
      return 1;
    }
    if (released.record.resources[resource] !== null) {
      process.stderr.write(`The ${resource} ownership record changed before release. The current claim remains in place.\n`);
      return 1;
    }
    process.stdout.write(`Released ${resource}, which was held by a conversation with no session id.\n`);
    await warnIfStillRunning(resource, record);
    return 0;
  }

  const holder = typeof options.holder === 'string' ? options.holder : '';
  if (!holder) {
    process.stderr.write(
      `${resource} is held by session ${entry.sessionId}.\n`
      + `Release it explicitly:\n  node scripts/dev-devices.mjs release --resource ${resource} --holder ${entry.sessionId}\n`,
    );
    return 1;
  }
  if (holder.length < 8 && holder !== String(entry.sessionId)) {
    process.stderr.write(`Pass at least 8 characters of the holder session id (${entry.sessionId}).\n`);
    return 1;
  }
  if (!String(entry.sessionId).startsWith(holder)) {
    process.stderr.write(`${resource} is held by session ${entry.sessionId}, which does not match --holder ${holder}.\n`);
    return 1;
  }

  const released = deviceOwner.release([resource], {}, {
    force: true,
    holder,
    allowActiveDetachedMetroRelease: Boolean(options.force),
    expectedEntries: { [resource]: entry },
  });
  if (!released.acquired) {
    process.stderr.write('The ownership record was busy; nothing was released. Try again.\n');
    return 1;
  }
  if (released.record.resources[resource] !== null) {
    process.stderr.write(`The ${resource} ownership record changed before release. The current claim remains in place.\n`);
    return 1;
  }
  process.stdout.write(`Released ${resource} (was session ${entry.sessionId}).\n`);
  await warnIfStillRunning(resource, record);
  return 0;
}

function readAllStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function check(options) {
  if (options.stdin) {
    let commands;
    try {
      commands = JSON.parse(readAllStdin());
    } catch {
      process.stderr.write('check --stdin expects a JSON array of command strings.\n');
      return 1;
    }
    if (!Array.isArray(commands)) {
      process.stderr.write('check --stdin expects a JSON array of command strings.\n');
      return 1;
    }
    const results = commands.map((command) => ({
      command: String(command ?? ''),
      ...classifyDeviceCommand(String(command ?? '')),
    }));
    process.stdout.write(`${JSON.stringify(results)}\n`);
    return 0;
  }
  const command = typeof options.command === 'string' ? options.command : '';
  if (!command) {
    process.stderr.write('Pass --command "<shell command>", or --stdin for a batch.\n');
    return 1;
  }
  process.stdout.write(`${JSON.stringify({ command, ...classifyDeviceCommand(command) }, null, 2)}\n`);
  return 0;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const subcommand = options._[0] || 'status';
  if (subcommand === 'status') return status(options);
  if (subcommand === 'claim') return claimCommand(options);
  if (subcommand === 'release') return release(options);
  if (subcommand === 'check') return check(options);
  process.stderr.write('Usage: dev-devices.mjs [status|claim|release|check] [options]\n');
  return 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    process.stderr.write(`devices: ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
