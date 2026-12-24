#!/usr/bin/env node
/**
 * Stop hook: refreshes held-resource heartbeats and reminds a conversation once
 * if it ends a turn while still holding a running emulator or physical device.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import deviceOwner from '../dev-device-owner.js';

const MAX_BLOCKS_PER_SESSION = 1;

function allow() {
  process.exit(0);
}

function counterFile(identity) {
  const key = String(identity.sessionId || identity.transcriptPath || 'unknown-session');
  const digest = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `auto-silent-timer-device-stop-${digest}.json`);
}

function blocksSoFar(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).blocks || 0;
  } catch {
    return 0;
  }
}

function formatReminder(held) {
  const lines = ['This conversation still holds shared test hardware:', ''];
  for (const { resource, entry } of held) {
    lines.push(`  ${resource} (claimed ${entry.claimedAt})`);
  }
  lines.push('');
  lines.push('If device work is finished, shut down the exact owned emulator before releasing the claim:');
  lines.push('  1. Shut down the emulator (device_close with shutdown: true, or adb -s <serial> emu kill).');
  lines.push('  2. Confirm it is gone (npm run devices).');
  lines.push('  3. node scripts/dev-devices.mjs release --resource <name> --holder <this session id>');
  lines.push('  4. npm run devices (confirm owner unclaimed).');
  lines.push('');
  lines.push('Leave it running only if Tim needs to inspect the screen, and keep the claim while it stays open.');
  lines.push('This reminder fires once per conversation.');
  return lines.join('\n');
}

async function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return allow();
  }

  const identity = {
    sessionId: typeof input.session_id === 'string' ? input.session_id : null,
    transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : null,
  };
  if (!identity.sessionId && !identity.transcriptPath) return allow();

  const record = deviceOwner.readRecord();
  const mine = deviceOwner.ALL_RESOURCES.filter(
    (resource) => deviceOwner.isSameConversation(record.resources[resource], identity),
  );
  if (!mine.length) return allow();

  // Always refresh liveness and clear commandStartedAt before opening any sockets.
  deviceOwner.refresh(mine, identity);

  const reality = await deviceOwner.probeOwnedReality(deviceOwner.readRecord(), identity);
  const observedRunning = mine.filter((resource) => deviceOwner.resourceIsRunning(reality, resource));
  const mayBeRunning = mine.filter((resource) => deviceOwner.resourceMayBeRunning(reality, resource));
  if (observedRunning.length) {
    deviceOwner.refresh(mine, identity, { running: new Set(observedRunning) });
  }

  if (!mayBeRunning.length || input.stop_hook_active === true) return allow();

  const current = deviceOwner.readRecord();
  const held = mayBeRunning
    .filter((resource) => deviceOwner.isSameConversation(current.resources[resource], identity))
    .map((resource) => ({ resource, entry: current.resources[resource] }));
  if (!held.length) return allow();

  const file = counterFile(identity);
  const already = blocksSoFar(file);
  if (already >= MAX_BLOCKS_PER_SESSION) return allow();
  try {
    fs.writeFileSync(file, JSON.stringify({ blocks: already + 1 }), 'utf8');
  } catch {
    return allow();
  }

  process.stdout.write(
    JSON.stringify({ decision: 'block', reason: formatReminder(held) }),
    () => process.exit(0),
  );
}

main().catch(() => allow());
