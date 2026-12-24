/**
 * The machine's blocker list, read from Node.
 *
 * The owner lists process names, one per line, in
 * ~/.stfuai/emulator-launch-blockers.txt. While one of them runs, no emulator
 * starts (Assert-NoEmulatorLaunchBlocker in scripts/device-launch-ownership.ps1)
 * and no heavy run starts: the shared heavy-run queue admits nothing
 * (scripts/heavy-run-queue.mjs) and a shell hook refuses heavy commands typed
 * outside the queue (scripts/hooks/refuse-heavy-run-during-blocker.mjs). The file
 * keeps its first name because the owner's machines already have it.
 *
 * The parsing here must match the PowerShell function line for line: a name
 * matches exactly, ignoring case; surrounding quotes, a full path and a ".exe"
 * suffix reduce to the process name; "#" starts a comment at the start of a line
 * or after whitespace; wildcard characters are literal. A test in
 * scripts/tests/machine-blockers.test.mjs runs both against the same lines.
 *
 * No literal em-dash may appear in this file.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const BLOCKER_LIST_VARIABLE = 'STFUAI_EMULATOR_BLOCKERS_FILE';

export function blockerListPath(env = process.env) {
  const override = String(env[BLOCKER_LIST_VARIABLE] || '').trim();
  return override || path.join(os.homedir(), '.stfuai', 'emulator-launch-blockers.txt');
}

/** The process names a list file names, in file order, without duplicates. */
export function parseBlockerList(text) {
  const names = [];
  for (const line of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const unquoted = line.replace(/(^|\s)#.*$/, '').trim().replace(/^["']+|["']+$/g, '');
    if (!unquoted) continue;
    const name = unquoted.split(/[\\/]/).at(-1).replace(/\.exe$/i, '');
    if (name && !names.some(known => known.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  return names;
}

/** Process names, one per line, as PowerShell prints `(Get-Process).ProcessName`. */
export function processNamesFromLines(output) {
  return String(output).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

/** Process names from `ps -axo comm=` output: the executable's file name. */
export function processNamesFromPs(output) {
  return String(output).split(/\r?\n/).map(line => line.trim().split('/').at(-1)).filter(Boolean);
}

/**
 * The names of the processes running now. One windowless child with a
 * deadline; throws when the list cannot be read, and each caller decides what an
 * unreadable list means.
 */
export function listProcessNames({ platform = process.platform, env = process.env, run = execFileSync } = {}) {
  // Only ends a listing that has stalled; a healthy one has taken over 30 seconds (below).
  const options = { encoding: 'utf8', windowsHide: true, timeout: 2 * 60_000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] };
  if (platform === 'win32') {
    // Get-Process, which is also what the PowerShell launch guard reads. The
    // `tasklist` command asks the system's management service instead, and on a
    // loaded machine it did not answer in 30 seconds while Get-Process answered in
    // about two (observed 2026-11-28, Windows 11 desktop, several agent sessions
    // running heavy work).
    const system = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
    const powershell = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return processNamesFromLines(run(powershell, ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', '(Get-Process).ProcessName'], options));
  }
  return processNamesFromPs(run('ps', ['-axo', 'comm='], options));
}

/**
 * The list file's text. Windows PowerShell 5.1 writes UTF-16 with a byte-order
 * mark from `>` and `Out-File`, and Get-Content reads that back, so a list the
 * owner made that way must read the same here and not as a file naming nothing.
 */
export function decodeListFile(bytes) {
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * The listed processes that are running now, as the list spells them. An absent
 * or empty list means no blockers, and the process list is not read at all. A
 * process list that cannot be read throws.
 */
export function runningBlockers({ env = process.env, readList = file => decodeListFile(fs.readFileSync(file)), listProcesses = () => listProcessNames({ env }) } = {}) {
  let text;
  try { text = readList(blockerListPath(env)); } catch (error) { if (error?.code === 'ENOENT') return []; throw error; }
  const listed = parseBlockerList(text);
  if (!listed.length) return [];
  const running = new Set(listProcesses().map(name => name.toLowerCase()));
  return listed.filter(name => running.has(name.toLowerCase()));
}

/** "a", "a and b", "a, b and c". */
export function nameList(names) {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}
