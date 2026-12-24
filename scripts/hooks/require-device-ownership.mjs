#!/usr/bin/env node
/**
 * PreToolUse hook: enforces single-conversation ownership on the shared Android
 * emulator and physical test device using the same registry file as
 * STFUAI-Podcasts-Mobile.
 */
import { execFileSync } from 'node:child_process';
import process from 'node:process';

import deviceOwner from '../dev-device-owner.js';
import { blockerListPath, nameList, runningBlockers } from '../machine-blockers.mjs';
import { classifyDeviceCommand } from './deviceCommandLib.mjs';
import { allow, allowWithContext, commandFromInput, deny, parseHookInput, readStdin, SHELL_TOOL_NAMES } from './hookLib.mjs';

const MAX_PURPOSE_LENGTH = 160;

function shortDuration(fromIso, nowMs) {
  const from = Date.parse(fromIso || '');
  if (!Number.isFinite(from)) return 'an unknown time';
  const minutes = Math.round((nowMs - from) / 60000);
  if (minutes < 0) return 'a time in the future (check the machine clock)';
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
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

function truncate(value, limit) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function refusal(blocks, nowMs, reasons = []) {
  const lines = ['Shared test hardware is not available to this conversation.', ''];
  if (reasons.length) lines.push(`Why this command needs it: ${reasons.join('; ')}.`, '');

  for (const block of blocks) {
    const entry = block.entry || {};
    const held = shortDuration(entry.claimedAt, nowMs);
    const seen = shortDuration(entry.lastSeenAt, nowMs);
    lines.push(`  ${block.resource}:`);
    if (block.reason === 'unclaimed-running'
      || (block.reason === 'running-without-matching-owner' && !entry.sessionId && !entry.transcriptPath)) {
      lines.push('    Running with no recorded owner. Leave it untouched until its user shuts it down.');
      lines.push('    Recheck with node scripts/dev-devices.mjs status --json before claiming it.');
      continue;
    }
    if (block.reason === 'running-without-matching-owner') {
      lines.push('    Running with no matching conversation owner. Wait for confirmed shutdown.');
    }
    if (block.reason === 'owner-worktree-mismatch') {
      lines.push('    This session owns the resource from a different worktree.');
    }
    if (block.reason === 'launch-in-flight') {
      lines.push('    A launch is still in flight. Wait for the owner to finish or clean it up.');
    }
    if (block.reason === 'command-in-flight') {
      lines.push(`    That conversation started a device command ${shortDuration(entry.commandStartedAt, nowMs)} ago.`);
    }
    lines.push(`    held by session ${entry.sessionId || '(unknown)'}`);
    if (entry.worktree) lines.push(`    worktree     ${entry.worktree}`);
    if (entry.branch) lines.push(`    branch       ${entry.branch}`);
    if (entry.purpose) lines.push(`    doing        ${entry.purpose}`);
    lines.push(`    claimed      ${entry.claimedAt || 'unknown'} (${held} ago)`);
    lines.push(`    last active  ${entry.lastSeenAt || 'unknown'} (${seen} ago)`);
    if (entry.orphanedAt) {
      lines.push('    NOTE         that conversation ended while holding this resource.');
    }
    lines.push('');
  }

  const recordedHolders = blocks.filter((block) => block.entry?.sessionId);
  if (recordedHolders.length) {
    lines.push('After confirming the holder finished and the resource is stopped, release its claim:');
    for (const block of recordedHolders) {
      lines.push(`  node scripts/dev-devices.mjs release --resource ${block.resource} --holder ${block.entry.sessionId}`);
    }
  }
  lines.push('');
  lines.push('Do not bypass this check by targeting the device another way.');
  return lines.join('\n');
}

async function main() {
  const input = parseHookInput(await readStdin());
  if (!input || !SHELL_TOOL_NAMES.has(input.tool_name)) return allow();

  const command = commandFromInput(input.tool_input || input);
  if (!command || !command.trim()) return allow();

  // Pure classification runs first so non-device commands open zero sockets.
  const { resources, reasons, starts } = classifyDeviceCommand(command, {
    toolName: input.tool_name,
  });
  if (!resources.length) return allow();

  const starting = new Set(starts);
  if (starting.has(deviceOwner.RESOURCES.EMULATOR)) {
    try {
      const blockers = runningBlockers();
      if (blockers.length) {
        return deny(
          `Emulator start blocked while ${nameList(blockers)} is running `
          + `(listed in ${blockerListPath()}). Wait until it exits and retry.`,
        );
      }
    } catch (error) {
      // Fail closed only when a configured blocker list cannot be inspected;
      // runningBlockers returns [] without spawning when the list is absent or empty.
      const detail = error instanceof Error ? error.message : String(error);
      return deny(
        `Emulator start blocked because running processes could not be inspected (${detail}). `
        + `Check ${blockerListPath()} and retry.`,
      );
    }
  }

  const sessionId = typeof input.session_id === 'string' && input.session_id.trim() ? input.session_id : null;
  const transcriptPath = typeof input.transcript_path === 'string' && input.transcript_path.trim()
    ? input.transcript_path
    : null;
  if (!sessionId && !transcriptPath) return allow();

  const reality = await deviceOwner.probeReality();
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd : process.cwd();
  const worktree = deviceOwner.worktreeRoot(cwd);
  const identity = {
    sessionId,
    transcriptPath,
    worktree,
    branch: currentBranch(worktree),
    purpose: truncate(command, MAX_PURPOSE_LENGTH),
    matchedBecause: truncate(reasons.join('; '), MAX_PURPOSE_LENGTH),
  };

  const nowMs = Date.now();
  const record = deviceOwner.readRecord();
  const verdict = deviceOwner.decide({ resources, identity, record, reality });
  if (!verdict.allow) return deny(refusal(verdict.blocks, nowMs, reasons));

  const observed = {
    emulatorSerials: reality[deviceOwner.RESOURCES.EMULATOR].serials,
    physicalSerials: reality[deviceOwner.RESOURCES.PHYSICAL].serials,
    iosDeviceSerials: reality[deviceOwner.RESOURCES.IOS_DEVICE].serials,
    metroPort: reality[deviceOwner.RESOURCES.METRO].port,
  };
  const provedFree = new Set(resources.filter((r) => deviceOwner.resourceProvedFree(reality, r)));
  const runningNow = new Set(resources.filter((r) => deviceOwner.resourceIsRunning(reality, r)));

  const outcome = deviceOwner.claim(resources, identity, {
    observed,
    running: runningNow,
    provedFree,
    starting,
    commandInFlight: true,
    requireMatchingWorktree: true,
  });
  if (outcome.lost && outcome.lost.length) return deny(refusal(outcome.lost, nowMs, reasons));
  if (outcome.acquired !== true) {
    return allowWithContext(
      'The shared device ownership record was busy, so this command ran without recording a claim. '
      + 'Run npm run devices to verify ownership.',
    );
  }

  const notes = [];
  for (const adoption of verdict.adopted) {
    if (adoption.abandoned && adoption.previous) {
      notes.push(
        `Took over ${adoption.resource}, which session ${adoption.previous.sessionId} left behind when it ended.`,
      );
    } else if (adoption.previous) {
      notes.push(
        `Took over ${adoption.resource} from session ${adoption.previous.sessionId}, whose claim went quiet `
        + `${shortDuration(adoption.previous.lastSeenAt, nowMs)} ago.`,
      );
    } else {
      notes.push(`Adopted ${adoption.resource}: already running and unowned when this command claimed it.`);
    }
  }
  if (notes.length) return allowWithContext(notes.join(' '));
  return allow();
}

main().catch(() => allow());
