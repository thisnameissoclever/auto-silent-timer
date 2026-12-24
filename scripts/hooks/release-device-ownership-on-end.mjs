#!/usr/bin/env node
/**
 * SessionEnd hook: releases resources proved free and marks still-running or
 * indeterminate resources orphaned so the next conversation sees who left them.
 */
import fs from 'node:fs';
import process from 'node:process';

import deviceOwner from '../dev-device-owner.js';

async function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return;
  }

  const identity = {
    sessionId: typeof input.session_id === 'string' ? input.session_id : null,
    transcriptPath: typeof input.transcript_path === 'string' ? input.transcript_path : null,
  };
  if (!identity.sessionId && !identity.transcriptPath) return;

  const record = deviceOwner.readRecord();
  const mine = deviceOwner.ALL_RESOURCES.filter(
    (resource) => deviceOwner.isSameConversation(record.resources[resource], identity),
  );
  if (!mine.length) return;

  const reality = await deviceOwner.probeOwnedReality(record, identity);
  const stillRunning = mine.filter((resource) => !deviceOwner.resourceProvedFree(reality, resource));
  deviceOwner.release(mine, identity, { stillRunning });
}

main()
  .catch(() => { /* session is ending */ })
  .finally(() => process.exit(0));
