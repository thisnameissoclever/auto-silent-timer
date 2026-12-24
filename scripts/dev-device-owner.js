/**
 * Ownership record and reality probes for the machine's shared live-testing
 * resources: the Android emulator, the physical test device, Metro, the iOS
 * Simulator, and the physical test iPhone.
 *
 * Why this exists. Several agent conversations run against one machine that has
 * one usable emulator, one shared physical test device, one Metro, and one iOS
 * Simulator. Two of them touching the same resource install over each other,
 * fight for the AVD lock, and produce bug hunts that are chasing the other
 * conversation. Nothing recorded who was using what, so a running emulator
 * could not be traced back to the conversation that started it.
 *
 * The load-bearing design rule, and the reason to read before editing:
 *
 *   THE RECORD IS THE GATE. REALITY IS WHAT EXPIRES IT.
 *
 * A live claim by another conversation refuses you. It is released by PROOF and
 * only by proof: a probe that positively established nothing is listening, an
 * eligible expiry/session end, or an explicit release. Automated claims for a
 * running emulator or Metro still require its matching conversation/worktree;
 * elapsed clocks and ended sessions do not authorize takeover.
 *
 * This is the opposite of what this file said for its first eight revisions, and
 * the inversion was the bug behind four consecutive rounds of repairs that each
 * introduced the failure the previous one had just removed. The reason is worth
 * stating plainly, because it is not obvious and it will look wrong to anyone
 * who reads only the old rule:
 *
 * Reality can prove two things. It can prove a resource is running, and it can
 * prove nothing is listening. It CANNOT prove that a conversation is not about
 * to use a device, and that is precisely the question a gate has to answer. An
 * agent that has recorded a claim and is still working is using the hardware
 * whether or not a socket can see it yet. Asking reality that question produced
 * an ever-growing pile of "uncertainty" machinery, and every configuration of it
 * either refused work nobody was doing or handed out hardware somebody held.
 *
 * The record answers it directly, because it is a statement of intent rather
 * than an observation. Reality then does the one job it is actually good at:
 * proving a claim obsolete.
 *
 * Deadlock is bounded by the three release paths above. The only claim that
 * outlives its usefulness is one whose resource cannot be probed at all while
 * its conversation stays open, which is rare, is reported by /devices, and is
 * one command to clear.
 *
 * Probes are sockets only. Nothing here spawns a child process, and nothing
 * here starts an adb server: `adb devices` forks a daemon when none is running,
 * which is a state change, and a read-only gate that mutates the thing it is
 * inspecting is not read-only. The raw host protocol gives the same answer
 * without that side effect.
 *
 * CommonJS on purpose. `resolve-adb.js` and `assert-adb-target.js` are CommonJS
 * and `require()` cannot load an `.mjs` file, while the ESM hooks import this
 * without ceremony. The dependency only runs in one direction.
 *
 * No literal em-dash may appear in this file.
 */

const { Buffer } = require('node:buffer');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const projectIdentity = require('./project-root-identity.cjs');

const RESOURCES = Object.freeze({
  EMULATOR: 'emulator',
  PHYSICAL: 'physical-device',
  METRO: 'metro',
  // The iOS Simulator, which is a fourth piece of shared hardware and not a
  // spelling of EMULATOR. Everywhere in this repository "emulator" means the
  // Android AVD: it is probed over adb, addressed by an emulator-NNNN serial,
  // and launched by the Android tooling. Folding the simulator into it would
  // refuse Android work to a conversation driving an iPhone and the reverse,
  // which is the false positive this whole file keeps warning about.
  IOS_SIMULATOR: 'ios-simulator',
  // The physical test iPhone, reached through Apple's device service (usbmuxd).
  // A separate resource from both the simulator and the Android tablet for the
  // same reason the simulator is: one conversation installing on the iPhone says
  // nothing about who may use the other two, and folding them together would
  // refuse work nobody is doing.
  IOS_DEVICE: 'ios-device',
});

const ALL_RESOURCES = Object.freeze([
  RESOURCES.EMULATOR, RESOURCES.PHYSICAL, RESOURCES.METRO, RESOURCES.IOS_SIMULATOR,
  RESOURCES.IOS_DEVICE,
]);

const RECORD_VERSION = 1;
const DEFAULT_METRO_PORT = 8081;
const DEFAULT_ADB_PORT = 5037;

// Emulator modes in this repo force ANDROID_ADB_SERVER_PORT=5038 (see
// scripts/android-local-build.ps1 and scripts/validate-fix-emulator.ps1), so an
// emulator started by the repo's own tooling is invisible on the default 5037.
// A probe that trusts only the environment variable reports "no emulator" with
// complete confidence while one is running, which is the single most damaging
// wrong answer this module could give.
const REPO_EMULATOR_ADB_PORT = 5038;

// The standard emulator console range. Each running emulator claims an even
// console port starting at 5554, with adb on the odd port above it.
const DEFAULT_CONSOLE_PORT_FLOOR = 5554;
const DEFAULT_CONSOLE_PORT_CEILING = 5584;

// Apple's device service. On Windows the Apple Devices app's
// AppleMobileDeviceProcess listens on this loopback port; on macOS and Linux
// usbmuxd listens on a Unix socket instead. pymobiledevice3 reads the same one,
// so a phone this probe lists is a phone every iPhone command can reach.
const DEFAULT_USBMUX_PORT = 27015;
const DEFAULT_USBMUX_SOCKET = '/var/run/usbmuxd';

// Sized for a loaded Windows workstation, not an idle one. A live loopback
// listener answers in milliseconds, and a closed port refuses at once, so these
// budgets are only ever spent on a listener that accepts and then stalls. The
// earlier 600/400 ms pair was shorter than a scheduling stall under a heavy
// build or test run: a Metro that was running answered 'no answer', was
// reported indeterminate, and the device-ownership hook let a launch through.
// SOCKET_TIMEOUT_MS is per request and Metro identity can need two requests
// (status, then project root), so PROBE_TIMEOUT_MS must stay above twice it.
// The hook's own limit in .claude/settings.json is 15 s, far above this.
//
// STOPGAP, labeled as one: a longer budget makes a missed live Metro rarer, it
// does not remove the case. A Metro whose event loop is blocked longer than
// PROBE_TIMEOUT_MS is still reported indeterminate, and the hook still lets an
// indeterminate, unclaimed Metro start through. Denying that case is a policy
// decision for the owner.
const SOCKET_TIMEOUT_MS = 2000;
const PROBE_TIMEOUT_MS = 4500;
const LOCK_TIMEOUT_MS = 300;
const LOCK_STALE_MS = 5000;
// How far a timestamp may sit in the future before it is treated as broken
// rather than merely fresh. Ordinary clock jitter between processes on one
// machine is milliseconds; a minute is generous and still catches the real cases.
const CLOCK_SKEW_TOLERANCE_MS = 60000;
// The device listing is a few hundred bytes. A cap keeps a malformed or hostile
// frame from growing this buffer without bound; the console and HTTP probes
// already had one and this did not.
const MAX_ADB_PAYLOAD_BYTES = 1 << 20;
// Distinct from null. Null means nothing is listening, which is an answer;
// this means something accepted the connection and then never replied, which is
// not. Only the second makes a probe result indeterminate.
const UNANSWERED = Symbol('unanswered');
const RENAME_RETRY_DELAYS_MS = [15, 30, 60];

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

/**
 * Every port worth probing, resolved from the environment once.
 *
 * Exported so tests can point every probe at a fake server. Any hardcoded port
 * elsewhere in this module is a bug: it would make the test suite depend on
 * whether the developer happens to have an emulator running.
 */
function configuredPorts(env = process.env) {
  // An explicit list that parses to nothing must not silently switch a probe
  // off. It used to: an empty array made Promise.all resolve to [], which is not
  // the null that marks a degraded probe, so every resource reported "not
  // running" with full confidence. One typo in a shell profile disabled the gate.
  const parseList = (value) => String(value || '')
    .split(',')
    .map((entry) => positiveInteger(entry, null))
    .filter(Boolean);

  const explicitAdb = parseList(env.STFUAI_ADB_SERVER_PORTS);
  // The DEFAULT list is a union, not a replacement. An explicit
  // STFUAI_ADB_SERVER_PORTS still replaces it outright, which is what lets a test
  // point every probe at a fake server.
  // Setting ANDROID_ADB_SERVER_PORT=5038 (which both
  // android-local-build.ps1 and validate-fix-emulator.ps1 do) used to REPLACE
  // 5037 in this list rather than add to it, so a physical device attached to
  // the standard server became invisible and got handed to the next conversation
  // that asked. Both servers matter: emulators live on one, devices on the other.
  const adbPorts = explicitAdb.length ? explicitAdb : [
    DEFAULT_ADB_PORT,
    positiveInteger(env.ANDROID_ADB_SERVER_PORT, DEFAULT_ADB_PORT),
    REPO_EMULATOR_ADB_PORT,
  ];

  const explicitConsole = parseList(env.STFUAI_EMULATOR_CONSOLE_PORTS);
  const consolePorts = explicitConsole.length ? explicitConsole : Array.from(
    { length: (DEFAULT_CONSOLE_PORT_CEILING - DEFAULT_CONSOLE_PORT_FLOOR) / 2 + 1 },
    (unused, index) => DEFAULT_CONSOLE_PORT_FLOOR + index * 2,
  );

  return {
    adbPorts: [...new Set(adbPorts)],
    consolePorts: [...new Set(consolePorts)],
    metroPort: positiveInteger(env.STFUAI_METRO_PORT, DEFAULT_METRO_PORT),
    usbmux: usbmuxTarget(env),
  };
}

/**
 * Where Apple's device service listens. STFUAI_USBMUX_PORT points the probe at
 * a TCP port on any platform, which is how the tests reach a fake service and
 * how they keep a real phone on the developer's machine out of their results.
 */
function usbmuxTarget(env = process.env, platform = process.platform) {
  const port = positiveInteger(env.STFUAI_USBMUX_PORT, null);
  if (port) return { port };
  if (env.STFUAI_USBMUX_SOCKET) return { path: String(env.STFUAI_USBMUX_SOCKET) };
  return platform === 'win32' ? { port: DEFAULT_USBMUX_PORT } : { path: DEFAULT_USBMUX_SOCKET };
}

/**
 * The identity Metro serves for a project root. Must match metro.config.js, and does by construction:
 * both ask scripts/project-root-identity.cjs, so a worktree reached through a directory link has one id.
 */
function metroProjectRootId(projectRoot) {
  return projectIdentity.projectRootId(projectRoot);
}

/**
 * A worktree path reduced to something two sources can be compared on.
 *
 * This is how a holder is matched back to a conversation, and it exists because
 * matching on session id turned out to be impossible. The hook payload's
 * `session_id` and the id the session-listing tool reports are DIFFERENT ID
 * SPACES, not two spellings of one id: a listed id like `local_db807281-...`
 * appears nowhere in the transcript filenames the hooks see. Joining on it would
 * match nothing and quietly report every holder as unknown.
 *
 * The working directory is reported by both sides and is the same string, so it
 * is the join key. Windows makes that comparison case-insensitive and
 * separator-insensitive, hence the normalizing.
 *
 * Links are resolved first. A directory link above a worktree (the Claude desktop app's session
 * worktrees on Windows can sit behind a directory link) gives it two spellings, and different tools report
 * different ones: the shell and `process.cwd()` keep the entered path, while Node's module loader,
 * `fs.realpathSync` and `git rev-parse --show-toplevel` give the real one. One conversation can
 * therefore hand this module both, and comparing them as text refused the conversation's own claim as
 * `owner-worktree-mismatch`. A path that does not exist (a claim can name a worktree removed since)
 * and a relative one keep the spelling they had, so ordinary paths normalize exactly as before.
 */
function normalizeWorktreePath(value) {
  const text = String(value || '');
  return (projectIdentity.resolveLinks(text) ?? text)
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * The checkout a directory belongs to: the nearest ancestor holding a `.git`
 * entry (a directory in a primary checkout, a file in a linked worktree).
 *
 * A claim records the worktree it was made from, and a later claim from the
 * same session must match it. Recording the shell's working directory instead
 * meant a command run from `scripts/` claimed `<worktree>/scripts`, and the same
 * session's next launch from the worktree root was refused as "a different
 * worktree". A plain filesystem walk, not `git rev-parse`, because this runs on
 * the hook path before shell commands and must not spawn a child process. A
 * directory outside any checkout is returned unchanged.
 */
function worktreeRoot(directory) {
  if (typeof directory !== 'string' || !directory.trim()) return directory;
  const start = path.resolve(directory);
  for (let current = start; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, '.git'))) return current;
    if (path.dirname(current) === current) return start;
  }
}

function recordPath(env = process.env) {
  const override = String(env.STFUAI_DEVICE_OWNER_FILE || '').trim();
  return override || path.join(os.tmpdir(), 'stfuai-live-testing-owner.json');
}

// ---------------------------------------------------------------------------
// Reality probes
// ---------------------------------------------------------------------------

/**
 * One adb host-protocol request over a raw socket.
 *
 * Wire format: a four digit lowercase hex length followed by the payload. The
 * reply is `OKAY` or `FAIL`, then a four digit hex length, then that many bytes.
 * Speaking this directly is what keeps the probe from starting a daemon.
 */
function adbHostRequest(port, payload, timeoutMs = SOCKET_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const framed = `${payload.length.toString(16).padStart(4, '0')}${payload}`;
    const socket = net.connect({ port, host: '127.0.0.1' });
    let buffer = Buffer.alloc(0);
    let settled = false;
    // Whether anything answered the door matters as much as what it said. A
    // refused connection is an ANSWER ("nothing is listening"); a connection that
    // is accepted and then goes quiet is not an answer at all, and reporting the
    // second as the first is how a wedged adb server got read as "no devices
    // attached" and its device handed to the next conversation.
    let connected = false;

    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => { connected = true; socket.write(framed); });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_ADB_PAYLOAD_BYTES + 8) return done(null);
      if (buffer.length < 8) return;
      const status = buffer.subarray(0, 4).toString('ascii');
      if (status !== 'OKAY') return done(null);
      const length = Number.parseInt(buffer.subarray(4, 8).toString('ascii'), 16);
      // A negative or absurd length is a malformed frame, not an empty reply.
      // `parseInt` accepts "-001" as -1, which passed an Integer-only check and
      // then produced an empty string, which this module read as "server up, no
      // devices attached". That is the worst possible wrong answer here: it hands
      // a device that IS in use to the next conversation that asks.
      if (!Number.isInteger(length) || length < 0 || length > MAX_ADB_PAYLOAD_BYTES) return done(null);
      if (buffer.length < 8 + length) return;
      return done(buffer.subarray(8, 8 + length).toString('utf8'));
    });
    socket.once('error', () => done(null));
    // Accepted then silent means indeterminate, not absent.
    socket.once('timeout', () => done(connected ? UNANSWERED : null));
    // A server that answers OKAY and then closes without the full payload still
    // told us it is alive; treat what arrived as the answer rather than nothing.
    socket.once('close', () => {
      if (settled) return;
      // Connected and then cut off is "no answer", not "nothing there". Reporting
      // a server that died mid-reply as an absence is what lets the next
      // conversation walk onto a device somebody is using.
      if (connected && buffer.length < 8) return done(UNANSWERED);
      if (buffer.length < 8 || buffer.subarray(0, 4).toString('ascii') !== 'OKAY') return done(null);
      // The same validation the data path does. Returning whatever arrived was a
      // second route to the answer this probe must never give: a server that died
      // after writing its header yielded an empty listing, which reads as
      // 'server up, no devices attached' and hands a device that IS in use to
      // whoever asks next.
      const declared = Number.parseInt(buffer.subarray(4, 8).toString('ascii'), 16);
      if (!Number.isInteger(declared) || declared < 0) return done(UNANSWERED);
      // A truncated payload is the server dying mid-listing. Treating the partial
      // read as the whole answer would silently drop every device after the cut.
      if (buffer.length - 8 < declared) return done(UNANSWERED);
      return done(buffer.subarray(8, 8 + declared).toString('utf8'));
    });
  });
}

function parseAdbDeviceListing(listing) {
  return String(listing || '')
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\S+)\s+(\S+)(?:\s|$)/))
    .filter((match) => match && match[1] !== 'List' && match[2] === 'device')
    .map((match) => match[1]);
}

async function probeAdbServer(port, timeoutMs = SOCKET_TIMEOUT_MS) {
  const listing = await adbHostRequest(port, 'host:devices', timeoutMs);
  if (listing === UNANSWERED) return { port, reachable: false, serials: [], indeterminate: true };
  if (listing === null) return { port, reachable: false, serials: [] };
  return { port, reachable: true, serials: parseAdbDeviceListing(listing) };
}

/**
 * Whether an emulator console is listening on a port.
 *
 * This catches the case the adb probe cannot see: an emulator alive while its
 * adb server is dead or was never started. We read the banner and close without
 * writing, so a live console is not disturbed.
 */
function probeEmulatorConsole(port, timeoutMs = SOCKET_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: '127.0.0.1' });
    let buffer = '';
    let settled = false;

    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };

    socket.setTimeout(timeoutMs);
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (/Android Console/i.test(buffer)) return done(port);
      if (buffer.length > 4096) return done(null);
    });
    // A refused connection is an answer; a silent one is not. A closed port
    // errors immediately, so a timeout here means something accepted or dropped
    // the connection without replying, which this must not report as absence.
    socket.once('error', () => done(null));
    socket.once('timeout', () => done(UNANSWERED));
    socket.once('close', () => done(/Android Console/i.test(buffer) ? port : null));
  });
}

function httpGet(port, requestPath, timeoutMs = SOCKET_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // node:http rather than fetch: this runs on a per-command hook path, where
    // undici's first-call bootstrap is a real cost. dev-state-check.mjs may use
    // fetch because SessionStart pays it once.
    const request = http.get(
      { host: '127.0.0.1', port, path: requestPath, timeout: timeoutMs },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          body += chunk;
          if (body.length <= 65536) return;
          // Settle here rather than only destroying. Destroying stops `end` from
          // firing, so the promise used to hang on an oversized body and was
          // rescued only by the deadline wrapper one level up; called directly it
          // never settled at all. What arrived is enough to answer the question.
          request.destroy();
          done({ status: response.statusCode, body, headers: response.headers });
        });
        // A Readable that emits an error with no listener throws out of the
        // process, which a read-only probe must never be able to do.
        response.on('error', () => done(null));
        response.on('end', () => done({ status: response.statusCode, body, headers: response.headers }));
      },
    );
    request.once('error', () => done(null));
    request.once('timeout', () => {
      request.destroy();
      // Same rule as the socket probes: a timeout is 'no answer', not 'not there'.
      done(UNANSWERED);
    });
  });
}

async function probeMetro(port, timeoutMs = SOCKET_TIMEOUT_MS) {
  const status = await httpGet(port, '/status', timeoutMs);
  // No answer is not the same as no server. Reporting a Metro that is merely
  // busy bundling as 'not serving' clears a second conversation to start another
  // on the same port.
  if (status === UNANSWERED) return { serving: false, port, projectRootId: null, indeterminate: true };
  if (!status || !String(status.body || '').includes('packager-status:running')) {
    return { serving: false, port, projectRootId: null };
  }

  // Prefer the header, which metro.config.js sets on EVERY response, so the
  // common case needs no second request at all. Two sequential requests at
  // SOCKET_TIMEOUT_MS could otherwise exceed the deadline wrapping this, and losing that
  // race threw away the liveness answer along with the identity: a Metro that
  // had just confirmed it was serving got reported as not serving.
  const headerId = status.headers && status.headers['x-stfuai-project-root'];
  if (typeof headerId === 'string' && headerId.trim()) {
    return { serving: true, port, projectRootId: headerId.trim() };
  }

  const identity = await httpGet(port, '/__stfuai_project_root', timeoutMs);
  const body = identity && identity.status === 200 ? String(identity.body || '').trim() : '';
  return { serving: true, port, projectRootId: body || null };
}

// The service's answer is a few hundred bytes per phone. The cap keeps a
// malformed length field from growing the buffer without bound.
const MAX_USBMUX_PAYLOAD_BYTES = 1 << 20;
const USBMUX_PLIST_VERSION = 1;
const USBMUX_PLIST_MESSAGE = 8;
const USBMUX_LIST_DEVICES = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
  + '<plist version="1.0"><dict>'
  + '<key>MessageType</key><string>ListDevices</string>'
  + '<key>ClientVersionString</key><string>stfuai-device-gate</string>'
  + '<key>ProgName</key><string>stfuai-device-gate</string>'
  + '</dict></plist>\n',
  'utf8',
);

function usbmuxListDevicesFrame() {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(16 + USBMUX_LIST_DEVICES.length, 0);
  header.writeUInt32LE(USBMUX_PLIST_VERSION, 4);
  header.writeUInt32LE(USBMUX_PLIST_MESSAGE, 8);
  header.writeUInt32LE(1, 12);
  return Buffer.concat([header, USBMUX_LIST_DEVICES]);
}

/**
 * The phones in a usbmuxd ListDevices reply, or null when the reply is not one.
 *
 * Read with patterns rather than a plist parser, because the reply is the
 * service's own fixed XML and this module takes no dependencies. Null is the
 * important case: a reply without a DeviceList is not an empty one, and reading
 * it as empty would report no phone with full confidence.
 */
function parseUsbmuxDeviceList(xml) {
  const text = String(xml || '');
  if (!/<key>DeviceList<\/key>\s*<array/.test(text)) return null;
  const devices = [];
  for (const match of text.matchAll(/<key>Properties<\/key>\s*<dict>([\s\S]*?)<\/dict>/g)) {
    const serial = match[1].match(/<key>SerialNumber<\/key>\s*<string>([^<]*)<\/string>/);
    const connection = match[1].match(/<key>ConnectionType<\/key>\s*<string>([^<]*)<\/string>/);
    if (!serial || !serial[1].trim()) continue;
    devices.push({ serial: serial[1].trim(), connectionType: connection ? connection[1].trim() : null });
  }
  return devices;
}

/**
 * Which iPhones Apple's device service can see, asked over its own socket.
 *
 * The same question `pymobiledevice3 usbmux list` asks, without the child
 * process this module never spawns: that tool opens this socket and sends this
 * message. Three answers, kept apart because they earn different treatment:
 *
 *   the service listed its phones     probed; running when the list is not empty
 *   nothing listens at all            NOT probed. The service is down, so nothing
 *                                     can say whether a phone is plugged in, and
 *                                     the phone must not read as free.
 *   it accepted and did not answer    probed but indeterminate, like a wedged adb
 */
function probeUsbmux(target, timeoutMs = SOCKET_TIMEOUT_MS) {
  const absent = {
    running: false, serials: [], connectionTypes: [], indeterminate: true, probed: false, serviceAbsent: true,
  };
  if (!target) return Promise.resolve(absent);
  return new Promise((resolve) => {
    const socket = target.path
      ? net.connect({ path: target.path })
      : net.connect({ port: target.port, host: '127.0.0.1' });
    let buffer = Buffer.alloc(0);
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const unanswered = { running: false, serials: [], connectionTypes: [], indeterminate: true };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => socket.write(usbmuxListDevicesFrame()));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 16) return undefined;
      const declared = buffer.readUInt32LE(0);
      if (declared < 16 || declared - 16 > MAX_USBMUX_PAYLOAD_BYTES) return done(unanswered);
      if (buffer.length < declared) return undefined;
      if (buffer.readUInt32LE(4) !== USBMUX_PLIST_VERSION || buffer.readUInt32LE(8) !== USBMUX_PLIST_MESSAGE) {
        return done(unanswered);
      }
      const devices = parseUsbmuxDeviceList(buffer.subarray(16, declared).toString('utf8'));
      if (!devices) return done(unanswered);
      const serials = [...new Set(devices.map((device) => device.serial))];
      const connectionTypes = [...new Set(devices.map((device) => device.connectionType).filter(Boolean))];
      return done({ running: serials.length > 0, serials, connectionTypes, indeterminate: false });
    });
    // A refused connection or a missing socket file means the service is not
    // running. Any other connection failure is read the same way, because in
    // every case no service answered for the phone.
    socket.once('error', () => done(absent));
    socket.once('timeout', () => done(unanswered));
    // Closed before a whole reply: the service went away mid-answer.
    socket.once('close', () => done(unanswered));
  });
}

function withDeadline(promise, ms, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(fallback), ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]);
}

function validMetroPort(port) {
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/** Record-based observations follow the reserved port rather than a shell default. */
async function probeRecordedReality(record, options = {}) {
  const entry = record.resources[RESOURCES.METRO];
  if (!entry) return probeReality(options);
  const env = options.env || process.env;
  const port = entry.observed?.metroPort;
  return probeReality({ ...options, ports: { ...configuredPorts(env), metroPort: validMetroPort(port) ? port : null } });
}

/**
 * What is actually running right now.
 *
 * Each resource carries its own `indeterminate` flag, meaning its probes could
 * not answer. The top-level `degraded` is the union of those and exists only for
 * reporting, so /devices can say the picture may be incomplete.
 *
 * WHAT THE FLAG IS FOR, and it is narrower than it looks. `indeterminate` draws
 * the line between "a probe positively established that nothing is listening"
 * and "a probe could not answer". Only the first releases another conversation's
 * claim, so one wedged adb port leaves a claim standing exactly where it was
 * instead of handing the hardware to whoever asks next. A live emulator answers
 * a loopback socket in single digit milliseconds, so silence that is not a
 * refused connection says more about the host than about the device.
 *
 * It NEVER overrides `running`. A resource a probe positively saw is actionable
 * however uncertain some other port was. An earlier caller skipped on the flag
 * alone, and a running emulator that one wedged adb port had marked uncertain
 * was then handed to a second conversation while the first was still using it.
 * Uncertainty can withhold a conclusion. It cannot un-see what was seen.
 */
async function probeOwnedReality(record, identity, options = {}) {
  return isSameConversation(record.resources[RESOURCES.METRO], identity)
    ? probeRecordedReality(record, options) : probeReality(options);
}

async function probeReality(options = {}) {
  const env = options.env || process.env;
  const ports = options.ports || configuredPorts(env);
  const deadline = options.timeoutMs || PROBE_TIMEOUT_MS;

  // One deadline for all three, awaited together. Awaiting them in sequence gave
  // each its own deadline, tripling the worst case on a path that
  // runs before every shell command, while the constant's name promised one
  // budget. They are independent, so there is no reason to serialize them.
  const [adbResults, consoleResults, metroResult, usbmuxResult] = await Promise.all([
    withDeadline(Promise.all(ports.adbPorts.map((port) => probeAdbServer(port))), deadline, null),
    withDeadline(Promise.all(ports.consolePorts.map((port) => probeEmulatorConsole(port))), deadline, null),
    withDeadline(ports.metroPort === null
      ? Promise.resolve({ serving: false, port: null, projectRootId: null, indeterminate: true, probed: false })
      : probeMetro(ports.metroPort), deadline, null),
    // A caller that passes its own ports without a usbmux target gets none,
    // rather than the real service: every production caller builds `ports` from
    // configuredPorts, which always names one, so only a test reaches this.
    withDeadline(probeUsbmux(ports.usbmux === undefined ? null : ports.usbmux), deadline, null),
  ]);

  const servers = adbResults || [];
  const emulatorSerials = [];
  const physicalSerials = [];
  let emulatorAdbPort = null;
  let physicalAdbPort = null;

  for (const server of servers) {
    for (const serial of server.serials) {
      if (/^emulator-\d+$/.test(serial)) {
        if (!emulatorSerials.includes(serial)) emulatorSerials.push(serial);
        if (emulatorAdbPort === null) emulatorAdbPort = server.port;
      } else {
        if (!physicalSerials.includes(serial)) physicalSerials.push(serial);
        if (physicalAdbPort === null) physicalAdbPort = server.port;
      }
    }
  }

  const consolePorts = (consoleResults || []).filter((port) => port !== null && port !== UNANSWERED);
  const consoleIndeterminate = consoleResults === null
    || (consoleResults || []).some((port) => port === UNANSWERED);

  // Indeterminacy is tracked PER RESOURCE, not once for the whole probe.
  //
  // A single flag covering everything was too blunt in both directions. Callers
  // that skipped enforcement on it let a wedged Metro excuse a busy emulator,
  // and a caller that also skipped RECORDING on it was worse still: a launch
  // begun while one probe was slow wrote nothing at all, the emulator came up
  // unowned, and the next conversation adopted it. That trades a phantom
  // reservation for a phantom vacancy, which is the same collision wearing a
  // different hat. A resource whose own probe answered is still actionable.
  const adbIndeterminate = adbResults === null
    || (adbResults || []).some((server) => server && server.indeterminate);
  const metroIndeterminate = metroResult === null || Boolean(metroResult && metroResult.indeterminate);

  // A console port that accepts and then says nothing DOES make the emulator
  // uncertain, and this was briefly changed to the opposite on the argument that
  // "a port that does not answer tells us nothing". The argument was right and
  // the conclusion was wrong: telling us nothing is exactly what uncertainty is,
  // and discarding it turned the one state this repository already documents,
  // an emulator process alive with its console wedged (see the --deep scan in
  // scripts/dev-devices.mjs), into a CONFIDENT report that no emulator exists.
  //
  // Confident is the damaging part. An uncertain resource is skipped, so the
  // holder's record survives untouched. A confidently absent one is claimable,
  // so the second conversation overwrote the first one's live claim and the
  // first was then refused its own emulator. Trading a missed launch for
  // locking the real holder out of running hardware is not a trade worth making.
  //
  // The cost this keeps is small and bounded: while some unrelated process
  // squats on a port in the 5554 to 5584 range with nothing else running, an
  // emulator launch goes unrecorded. It cannot suppress enforcement on an
  // emulator that IS seen, because `skippable` in the hook requires the resource
  // was not observed running before uncertainty excuses anything.

  return {
    // Kept for reporting: /devices says the picture may be incomplete. The gate
    // reads the per-resource flags instead.
    // A service that is not running is not a probe that failed to answer, so an
    // absent Apple device service leaves this alone; the iPhone row says it.
    degraded: adbIndeterminate || consoleIndeterminate || metroIndeterminate
      || usbmuxResult === null || Boolean(usbmuxResult.indeterminate && usbmuxResult.probed !== false),
    [RESOURCES.EMULATOR]: {
      running: emulatorSerials.length > 0 || consolePorts.length > 0,
      serials: emulatorSerials,
      adbPort: emulatorAdbPort,
      consolePorts,
      indeterminate: adbIndeterminate || consoleIndeterminate,
    },
    [RESOURCES.PHYSICAL]: {
      running: physicalSerials.length > 0,
      serials: physicalSerials,
      adbPort: physicalAdbPort,
      indeterminate: adbIndeterminate,
    },
    [RESOURCES.METRO]: {
      ...(metroResult || { serving: false, port: ports.metroPort, projectRootId: null }),
      indeterminate: metroIndeterminate,
    },
    // Never probed, and permanently indeterminate on purpose.
    //
    // A booted simulator answers no socket. The only authority on its state is
    // `xcrun simctl list devices booted`, which is a child process, and this
    // module spawns none: the header's reason is that a read-only gate must not
    // mutate what it inspects, and simctl starts CoreSimulatorService when none
    // is running, exactly as `adb devices` forks a daemon.
    //
    // A filesystem probe was measured and rejected. Observed 2026-09-08 on a
    // macOS 26.6 host with Xcode 26.6 and runtimes iOS 18.6 and 26.5: `simctl
    // list devices booted` reported zero booted devices, and two device
    // directories under ~/Library/Developer/CoreSimulator/Devices/<udid>/ still
    // held data/var/run/syslog.pid. The obvious marker therefore survives a
    // shutdown and cannot distinguish booted from not. Whether a booted device
    // adds a live syslog socket beside that pid file was not measured, and
    // undocumented Xcode internals are the wrong thing to build a gate on.
    //
    // What that costs, in full, because an earlier revision of this comment said
    // "exactly one thing" and three of the four were already live defects:
    //
    //   1. No probe can ever prove this resource free, so a claim releases only
    //      through the idle and stale clocks, an ended conversation, or an
    //      explicit release. The physical device lives with the second half of
    //      that too (see describeHold), though it IS probed.
    //   2. Nothing can confirm it running either, so `claim`'s launch window
    //      closes on the clock rather than on an observation.
    //   3. Anything that reads `running` as fact reads false here. That is why
    //      `resourceMayBeRunning` exists and why the Stop reminder and the
    //      end-of-conversation orphan mark consume it instead.
    //   4. Anything that REPORTS on it has to say nothing probed it rather than
    //      "nothing is running", which is what `probed: false` is read for.
    //
    // `probed: false` is set on this resource alone. The other three are probed,
    // so they carry no flag and `resourceIsProbed` defaults them to true.
    [RESOURCES.IOS_SIMULATOR]: { running: false, serials: [], indeterminate: true, probed: false },
    // Probed over Apple's device service, see probeUsbmux. Like the Android
    // tablet, a test iPhone stays plugged in, so "attached" is its resting state
    // and the claim clocks are what release a claim while it is attached. Unlike
    // the tablet, the service it is reached through can be down, and then the
    // resource is unprobed rather than free: `ensure` in iphone-link.ps1 brings
    // the service back and the phone with it.
    [RESOURCES.IOS_DEVICE]: usbmuxResult
      || { running: false, serials: [], connectionTypes: [], indeterminate: true },
  };
}

// ---------------------------------------------------------------------------
// The ownership record
// ---------------------------------------------------------------------------

// Adding a resource deliberately does NOT bump RECORD_VERSION. A version bump
// makes readRecord discard the whole file, which would drop every live claim the
// moment this ships and hand running hardware to the next conversation that
// asked.
//
// The READ direction has always tolerated a missing key: readRecord loops
// ALL_RESOURCES and treats an absent entry as null, so a record written before
// ios-simulator existed reads as unclaimed rather than corrupt. The WRITE
// direction did not, and saying it did was the false half of this comment. A
// build whose ALL_RESOURCES lacks a key rebuilt the record from emptyRecord()
// and copied only the keys it knew, so its next write DELETED a live claim made
// by a build that has the key. readRecord now copies unknown resource keys
// through untouched, which makes the next addition safe in both directions.
//
// It cannot repair a checkout that predates this change, and there is no way to
// make it: that code is already on disk and nothing here runs inside it. Until
// every worktree on the host is past this commit, a three-resource checkout
// keeps erasing an ios-simulator claim on its next write. The check is
// `git -C <worktree> rev-parse HEAD` per worktree, because a deleted key and a
// key that was never written are the same bytes and the record cannot tell you
// which one you are looking at.
// Names that reach an object's shape rather than a resource. `__proto__` is not
// here because the character class above already refuses the underscores; these
// two are ordinary lowercase words and would otherwise pass.
const FORBIDDEN_RESOURCE_KEYS = new Set(['constructor', 'prototype']);

function emptyRecord() {
  return {
    version: RECORD_VERSION,
    resources: {
      [RESOURCES.EMULATOR]: null,
      [RESOURCES.PHYSICAL]: null,
      [RESOURCES.METRO]: null,
      [RESOURCES.IOS_SIMULATOR]: null,
      [RESOURCES.IOS_DEVICE]: null,
    },
  };
}

/**
 * The record, or an empty one.
 *
 * Legacy status readers treat damaged data as empty. Strict readers and every
 * claim writer reject damaged existing data, preserving reservations that
 * cannot safely be reconstructed. A genuinely absent file starts empty.
 *
 * A resource key this build does not know is copied through rather than dropped,
 * so that a newer build's claim survives a write by an older one. See the
 * comment on emptyRecord for why that matters and what it cannot fix.
 */
function readRecord(options = {}) {
  const file = options.recordPath || recordPath(options.env || process.env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== RECORD_VERSION) {
      if (options.strict) throw new Error('The existing ownership record has an invalid version or shape.');
      return emptyRecord();
    }
    if (options.strict && (!parsed.resources || typeof parsed.resources !== 'object' || Array.isArray(parsed.resources))) {
      throw new Error('The existing ownership resource map is invalid.');
    }
    const record = emptyRecord();
    const parsedResources = parsed.resources && typeof parsed.resources === 'object' ? parsed.resources : {};
    for (const resource of ALL_RESOURCES) {
      const entry = parsedResources[resource];
      if (options.strict && entry != null && (typeof entry !== 'object' || Array.isArray(entry)
          || (!entry.sessionId && !entry.transcriptPath))) {
        throw new Error(`The existing ${resource} ownership entry is invalid.`);
      }
      record.resources[resource] = entry && typeof entry === 'object' ? entry : null;
    }

    // Every key this build has never heard of, preserved verbatim. The name
    // filter is what keeps a hostile or corrupt file from reaching a prototype.
    // It has to name `constructor` and `prototype` explicitly: both match the
    // shape a resource name has, and the earlier claim that the character class
    // alone excluded them was wrong. `__proto__` is refused by the class itself.
    // Resource names start with a letter and hold letters, digits and hyphens by
    // construction (see RESOURCES), so the filter costs nothing real, and a key
    // it refuses is dropped rather than carried, which is the same outcome the
    // whole file had before the copy-through existed.
    for (const key of Object.keys(parsedResources)) {
      if (Object.prototype.hasOwnProperty.call(record.resources, key)) continue;
      if (!/^[a-z][a-z0-9-]*$/.test(key)) continue;
      if (FORBIDDEN_RESOURCE_KEYS.has(key)) continue;
      record.resources[key] = parsedResources[key];
    }
    return record;
  } catch (error) {
    if (options.strict && error.code !== 'ENOENT') throw error;
    return emptyRecord();
  }
}

function writeRecordAtomic(record, options = {}) {
  const file = options.recordPath || recordPath(options.env || process.env);
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8');

  // On Windows a concurrent reader's open handle can make the replace fail with
  // EPERM or EBUSY for a moment. Retrying briefly is the difference between a
  // lost claim and a correct one; giving up silently would leave the record
  // describing a conversation that no longer holds the device.
  let lastError = null;
  for (const delay of [0, ...RENAME_RETRY_DELAYS_MS]) {
    if (delay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    try {
      fs.renameSync(temporary, file);
      return record;
    } catch (error) {
      lastError = error;
    }
  }
  try { fs.unlinkSync(temporary); } catch { /* the temp file is not worth a second failure */ }
  throw lastError;
}

/**
 * Run a read-modify-write under an exclusive lock.
 *
 * `mkdir` is the atomic primitive here: it either creates the directory or
 * throws EEXIST, with no window between the two.
 *
 * The stale-lock break is mandatory, not a nicety. A hook process killed
 * between acquire and release would otherwise leave a directory that refuses
 * every future claim from every conversation on the machine, which is precisely
 * the permanent deadlock this design exists to make impossible.
 *
 * Failing to acquire is not an error the caller should escalate: losing a claim
 * heals on the next command, whereas refusing the command does not.
 */
function withRecordLock(mutator, options = {}) {
  const file = options.recordPath || recordPath(options.env || process.env);
  const lock = `${file}.lock`;
  const deadline = Date.now() + (options.lockTimeoutMs || LOCK_TIMEOUT_MS);
  const staleMs = options.lockStaleMs || LOCK_STALE_MS;
  // Written inside the lock directory so release can tell "my lock" from "the
  // lock somebody took after breaking mine". Without it the release was
  // unconditional: a holder whose critical section outran the stale window got
  // its lock broken, a second process entered, and then the FIRST one's release
  // deleted the second one's lock. Mutual exclusion quietly stopped existing,
  // and nothing anywhere reported it.
  const token = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tokenFile = path.join(lock, 'owner');

  for (;;) {
    let created = false;
    try {
      fs.mkdirSync(lock);
      created = true;
      fs.writeFileSync(tokenFile, token, 'utf8');
      break;
    } catch (error) {
      // A directory created here whose token could not be written is worse than
      // no lock at all: nothing can ever prove it owns it, so it blocks every
      // caller until it ages out. Remove what this call made.
      if (created) {
        try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* nothing more to do */ }
        return { acquired: false, record: readRecord(options) };
      }
      if (error.code !== 'EEXIST') return { acquired: false, record: readRecord(options) };

      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(lock).mtimeMs;
      } catch (statError) {
        // Lock was released right before statSync; retry mkdirSync immediately
        // instead of breaking a brand-new lock created by another process.
        if (statError && statError.code === 'ENOENT') {
          if (Date.now() >= deadline) return { acquired: false, record: readRecord(options) };
          continue;
        }
        age = Infinity;
      }
      if (age > staleMs) {
        // Break by RENAME, not by delete. Deleting is check-then-act: one waiter
        // could stat a stale lock, be descheduled while another waiter broke it
        // and acquired a fresh one, and then delete that fresh lock and enter
        // alongside its owner. Rename is atomic, so exactly one breaker wins and
        // a lock created after the stat is never the one removed.
        const condemned = `${lock}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        try {
          fs.renameSync(lock, condemned);
          fs.rmSync(condemned, { recursive: true, force: true });
        } catch { /* another waiter won the break, or the lock is not removable */ }
      }
      if (Date.now() >= deadline) return { acquired: false, record: readRecord(options) };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }

  try {
    const record = readRecord(options);
    const next = mutator(record);
    if (next) {
      // Check the lock is still ours immediately before writing. Breaking a
      // stale lock is unconditional on whether its holder is alive, so a process
      // whose critical section outran the stale window could have its lock taken
      // by somebody who then claimed the resource, and would then overwrite that
      // newer claim with the state it read before losing the lock. Both
      // conversations would come away believing they held the emulator, which is
      // the collision this module exists to prevent. Declining to write is the
      // safe half: the caller sees `acquired: false` and reports that it could
      // not record, rather than recording something false.
      let stillMine = false;
      try { stillMine = fs.readFileSync(tokenFile, 'utf8') === token; } catch { stillMine = false; }
      if (!stillMine) return { acquired: false, record };
      writeRecordAtomic(next, options);
    }
    return { acquired: true, record: next || record };
  } finally {
    let mine = false;
    try { mine = fs.readFileSync(tokenFile, 'utf8') === token; } catch { mine = false; }
    if (mine) {
      try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* nothing left to unlock */ }
    }
  }
}

/**
 * Whether a record entry belongs to the calling conversation.
 *
 * Transcript path is checked as well as session id because a session id rotates
 * on /clear and on some resumes. Without this a conversation coming back from a
 * resume sees its own emulator as a stranger's and blocks itself, which is the
 * nastiest false block available and the one most likely to erode trust in the
 * whole gate.
 */
function isSameConversation(entry, identity) {
  if (!entry || !identity) return false;
  if (entry.sessionId && identity.sessionId && entry.sessionId === identity.sessionId) return true;
  return Boolean(
    entry.transcriptPath && identity.transcriptPath && entry.transcriptPath === identity.transcriptPath,
  );
}

function buildEntry(identity, options = {}) {
  const now = options.now || new Date().toISOString();
  return {
    sessionId: identity.sessionId || null,
    transcriptPath: identity.transcriptPath || null,
    worktree: identity.worktree || null,
    branch: identity.branch || null,
    purpose: identity.purpose || null,
    matchedBecause: identity.matchedBecause || null,
    claimedAt: now,
    confirmedRunningAt: options.confirmedRunning ? now : null,
    // Two clocks, because a claim has to answer two different questions and one
    // timestamp kept being asked to answer both.
    //
    // lastSeenAt: when the holder last USED this resource. It is what frees a
    // resource its holder has moved on from, and for the permanently attached
    // tablet it is the only thing that can, since no probe will ever prove a
    // plugged-in device free.
    //
    // lastAliveAt: when the holder's conversation last ended a turn, whatever it
    // spent that turn doing. It is what frees a resource whose conversation was
    // killed outright.
    //
    // Collapsing them broke in both directions, one per review round. Treating
    // every turn end as use meant one `adb shell` held the tablet for the rest of
    // a conversation's life. Treating no turn end as use meant a conversation
    // that installed the app and then spent half an hour writing code lost the
    // running emulator to somebody else at minute thirty, with the app still on
    // screen. Neither question can be dropped, so neither timestamp can be.
    lastSeenAt: now,
    lastAliveAt: now,
    observed: options.observed || null,
    // Set only by a command that STARTS this resource, and only until a probe
    // confirms it running. It is what tells a later reader that "nothing is
    // listening" is an expected mid-launch state rather than proof the holder
    // finished.
    startingAt: options.starting ? now : null,
    // Set while the holder is INSIDE a command against this resource, and
    // cleared at the turn end that proves the command returned.
    //
    // Without it the gate only ever saw command starts, so a command still
    // running looked exactly like an abandoned claim. Every device operation
    // that matters here outlasts the staleness window: an instrumented suite,
    // a release build, a debug build plus install. At minute 31 of a 40-minute
    // instrumented run the claim expired and a second conversation took the
    // emulator out from under a test that was still executing on it, which is
    // precisely the collision this module exists to prevent.
    commandStartedAt: options.commandInFlight ? now : null,
    orphanedAt: null,
  };
}

function runningResourceRequiresOwner(resource, running) {
  return Boolean(running) && (resource === RESOURCES.EMULATOR || resource === RESOURCES.METRO);
}

function launcherOwnershipBlocker(resource, entry, identity, running) {
  if (runningResourceRequiresOwner(resource, running) && !isSameConversation(entry, identity)) {
    return { entry: entry || null, reason: 'running-without-matching-owner' };
  }
  if ((resource === RESOURCES.EMULATOR || resource === RESOURCES.METRO)
      && isSameConversation(entry, identity)
      && normalizeWorktreePath(entry.worktree) !== normalizeWorktreePath(identity.worktree)) {
    return { entry, reason: 'owner-worktree-mismatch' };
  }
  return null;
}

/**
 * Claim resources, refusing to trample a claim that is still live.
 *
 * `options.running` is the set of resources a probe just saw running. Pass it,
 * and the claim is contested: the same rule `decide()` applies is re-applied
 * HERE, under the lock, and a resource another conversation still holds is
 * reported in `lost` instead of being overwritten.
 *
 * That re-check is the point. The probe and the decision both happen outside the
 * lock, so two conversations can each look, each see the resource free, and each
 * arrive here. Without a contest the second simply overwrote the first and both
 * walked away believing they held the emulator, which is the AVD-lock fight this
 * module exists to prevent. The lock alone only ever protected the file's
 * integrity, never the claim.
 *
 * `provedFree` names the resources a probe positively found nothing listening
 * on, and `starting` the ones this command is launching. Both feed the same
 * contest rule as decide(): provedFree is what lets a claim be taken, starting
 * is what earns the new claim a window in which its own absence is expected.
 *
 * Callers that legitimately have no probe (tests, the release path) may omit
 * `running`, which keeps the old unconditional behavior.
 */
function claim(resources, identity, options = {}) {
  const starting = options.starting instanceof Set
    ? options.starting
    : new Set(Array.isArray(options.starting) ? options.starting : []);
  const provedFree = options.provedFree instanceof Set
    ? options.provedFree
    : new Set(Array.isArray(options.provedFree) ? options.provedFree : []);
  const running = options.running instanceof Set
    ? options.running
    : new Set(Array.isArray(options.running) ? options.running : []);
  const contested = options.running !== undefined || options.provedFree !== undefined;
  let lost = [];
  let detachedMetroStartReceipt;

  // Every claimer must reject damaged existing data under the lock. Otherwise
  // an advisory hook can replace a lost reservation with a valid new claim
  // before a strict launcher has a chance to inspect the damaged record.
  const result = withRecordLock((record) => {
    // All or nothing. An earlier version wrote each resource as it went and
    // reported the contested ones afterwards, so a command that ended up REFUSED
    // still left claims on the resources it had already taken. Those leftovers
    // were pending claims on hardware this conversation never touched, and they
    // refused every other conversation for the full grace window while nothing
    // was running: the exact phantom-reservation deadlock this design exists to
    // prevent, created by the code meant to prevent it.
    const contests = [];
    const metroEntry = record.resources[RESOURCES.METRO];
    if (resources.includes(RESOURCES.METRO) && activeDetachedMetroStart(metroEntry, options)
        && (starting.has(RESOURCES.METRO) || options.detachedMetroStartId || !isSameConversation(metroEntry, identity))) {
      lost = [{ resource: RESOURCES.METRO, entry: metroEntry, reason: 'launch-in-flight' }];
      return null;
    }
    if (contested) {
      for (const resource of resources) {
        // Supported launchers fail closed even when shell hooks missed them.
        // Apply their stricter running/root requirements under this same lock.
        const existing = record.resources[resource];
        const ownershipBlocker = launcherOwnershipBlocker(resource, existing, identity, running.has(resource));
        if (ownershipBlocker) { contests.push({ resource, ...ownershipBlocker }); continue; }
        if (options.requireOwnedRunning && running.has(resource) && !isSameConversation(existing, identity)) {
          contests.push({ resource, entry: existing || null, reason: 'running-without-matching-owner' });
          continue;
        }
        if (options.requireMatchingWorktree && isSameConversation(existing, identity)
            && normalizeWorktreePath(existing.worktree) !== normalizeWorktreePath(identity.worktree)) {
          contests.push({ resource, entry: existing, reason: 'owner-worktree-mismatch' });
          continue;
        }
        if (resource === RESOURCES.METRO) {
          const probedPort = options.metroProbePort ?? options.observed?.metroPort;
          if (!validMetroPort(probedPort) || options.observed?.metroPort !== probedPort
              || (existing && existing.observed?.metroPort !== probedPort)) {
            contests.push({ resource, entry: existing || null, reason: 'metro-owner-port-not-probed' });
            continue;
          }
        }
        const blocker = claimBlockedBy(record.resources[resource], identity, provedFree.has(resource), options, resource === RESOURCES.EMULATOR && running.has(resource));
        if (blocker) contests.push({ resource, entry: blocker.entry, reason: blocker.reason });
      }
    }
    if (options.requireExistingOwner) {
      for (const resource of resources) {
        const existing = record.resources[resource];
        if (!isSameConversation(existing, identity)) {
          contests.push({
            resource,
            entry: existing || null,
            reason: existing ? 'renewal-held-by-another' : 'renewal-without-owner',
          });
          continue;
        }
        if (options.requireMatchingWorktree
            && normalizeWorktreePath(existing.worktree) !== normalizeWorktreePath(identity.worktree)) {
          contests.push({ resource, entry: existing, reason: 'owner-worktree-mismatch' });
        }
      }
    }
    if (contests.length) {
      lost = contests;
      return null;
    }

    let changed = false;
    for (const resource of resources) {
      const existing = record.resources[resource];
      // Per resource. One flag for the whole set marked a resource the caller
      // had just found idle as confirmed running, purely because another one
      // alongside it was.
      const confirmedRunning = contested ? running.has(resource) : Boolean(options.confirmedRunning);
      const carried = isSameConversation(existing, identity) ? existing : null;
      const entry = buildEntry(identity, {
        ...options, confirmedRunning, starting: starting.has(resource) && !confirmedRunning,
      });
      if (carried) {
        entry.claimedAt = carried.claimedAt || entry.claimedAt;
        // A later claim from the same session that has no transcript of its
        // own must not wipe the path the device hook already recorded.
        if (!entry.transcriptPath && carried.transcriptPath) entry.transcriptPath = carried.transcriptPath;
        // A blind renewal passes no observation. Replacing the recorded serial
        // list with null would forget which emulator this claim is about.
        if (!entry.observed && carried.observed) entry.observed = carried.observed;
        // Keep the ORIGINAL launch time, so a conversation cannot extend its own
        // boot window indefinitely by issuing more launching commands.
        entry.startingAt = confirmedRunning ? null : (carried.startingAt || entry.startingAt);
        entry.confirmedRunningAt = confirmedRunning
          ? (carried.confirmedRunningAt || entry.lastSeenAt)
          : carried.confirmedRunningAt;
        // commandStartedAt is deliberately NOT carried. Each command is its own
        // in-flight period, and re-stamping it is what keeps the ceiling
        // measuring the command actually running rather than the first one this
        // conversation ever ran. That is safe only because every production
        // claimer passes commandInFlight: true; a future claim path that omits it
        // would erase a running command's protection rather than leave it alone.
      }
      if (resource === RESOURCES.METRO && options.detachedMetroStartId) {
        // A lease that aged out is no longer a rollback target. Its ordinary
        // ownership fields remain the predecessor of this new attempt.
        const previous = existing ? { ...existing } : null;
        if (previous) delete previous.detachedMetroStart;
        entry.detachedMetroStart = { id: options.detachedMetroStartId, startedAt: entry.lastSeenAt,
          previousDigest: detachedMetroPredecessorDigest(previous) };
        detachedMetroStartReceipt = { previous, acquired: entry };
      } else if (resource === RESOURCES.METRO && activeDetachedMetroStart(carried, options)) {
        // A same-owner renewal cannot make a second detached start possible
        // or let the first attempt erase a newer claim, even in the same millisecond.
        entry.detachedMetroStart = { ...carried.detachedMetroStart, renewed: true };
      }
      record.resources[resource] = entry;
      changed = true;
    }
    return changed ? record : null;
  }, { ...options, strict: true });

  // `acquired` matters to the caller and used to be swallowed. When the lock
  // cannot be taken the mutator never runs, so no contest happened and nothing
  // was written; an empty `lost` then read as success and the gate was silently
  // off for as long as the lock stayed stuck.
  return detachedMetroStartReceipt ? { ...result, lost, detachedMetroStartReceipt } : { ...result, lost };
}

function detachedMetroPredecessorDigest(entry) {
  return crypto.createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

function activeDetachedMetroStart(entry, options = {}) {
  const marker = entry?.detachedMetroStart;
  if (!marker) return false;
  // After the permit is committed, clocks cannot establish that the CLI or an
  // owned descendant is gone. Keep the marker until the launcher proves settlement.
  if (marker.permitted === true) return true;
  const started = Date.parse(marker.startedAt);
  const now = options.now ? Date.parse(options.now) : Date.now();
  // An abandoned supervisor can only get a permit from a live exact reservation.
  // A later claim can replace this one after ten minutes regardless of boot overrides.
  return !Number.isFinite(started) || !Number.isFinite(now) || now - started < 600_000;
}

function settleDetachedMetroStart(identity, receipt, options = {}) {
  const acquired = receipt?.acquired;
  const attempt = acquired?.detachedMetroStart;
  if (!/^[a-f0-9]{32}$/.test(attempt?.id ?? '') || !Number.isFinite(Date.parse(attempt.startedAt)) || !Object.hasOwn(receipt, 'previous')
      || !isSameConversation(acquired, identity)
      || normalizeWorktreePath(acquired.worktree) !== normalizeWorktreePath(identity.worktree)
      || acquired.observed?.metroPort !== options.metroProbePort) {
    throw new Error('Invalid detached Metro start receipt.');
  }
  return withRecordLock(record => {
    const current = record.resources[RESOURCES.METRO];
    const marker = current?.detachedMetroStart;
    if (marker?.id !== attempt.id || marker.startedAt !== attempt.startedAt || !isSameConversation(current, identity)
        || normalizeWorktreePath(current.worktree) !== normalizeWorktreePath(identity.worktree)
        || current.observed?.metroPort !== options.metroProbePort) {
      if (options.permit) throw new Error('There is no active detached Metro start reservation for this attempt.');
      return null;
    }
    if (detachedMetroPredecessorDigest(receipt.previous) !== marker.previousDigest) {
      throw new Error('Detached Metro start receipt has a different predecessor.');
    }
    if (options.permit) {
      if (!activeDetachedMetroStart(current, options)) throw new Error('There is no active detached Metro start reservation for this attempt.');
      if (marker.permitted === true) throw new Error('This detached Metro start reservation already authorized its permit.');
      marker.permitted = true;
    } else if (options.restore && marker.permitted === true) {
      throw new Error('A permitted detached Metro start requires confirmed settlement.');
    } else if (options.restore && !marker.renewed && isDeepStrictEqual(current, acquired)) {
      record.resources[RESOURCES.METRO] = receipt.previous;
    } else {
      delete current.detachedMetroStart;
    }
    return record;
  }, { ...options, strict: true });
}

/**
 * Update this conversation's own entries.
 *
 * This IS the turn-end heartbeat; there is no other kind, and there used not to
 * be a way to say so. The function once took a flag choosing between turn-end
 * semantics and a plain "push every clock forward", and the second branch is the
 * one that made staleness unreachable: one `adb shell` then held the tablet for
 * the rest of the conversation's life, because a plugged-in device is never
 * absent and nothing else could ever free it. No caller wanted that branch, so
 * it is gone rather than documented, and a future caller cannot land on it.
 *
 * A turn end advances the liveness clock always, and the use clock only for a
 * resource this conversation had a command in flight against during that turn,
 * clearing the in-flight mark as it goes.
 *
 * CALL THIS ONLY AT A TURN END. Clearing the in-flight mark is unconditional, and
 * that mark is the one thing that outranks a probe proving the resource free, so
 * a mid-turn call made to record `observed` or `running` would strip a running
 * command's protection as a side effect of something unrelated.
 *
 * `running` names the resources a probe actually saw, per resource. One flag for
 * the whole set stamped `confirmedRunningAt` on hardware the probe never looked
 * at, which canceled a still-booting emulator's protection and let a second
 * conversation launch straight over it.
 */
function refresh(resources, identity, options = {}) {
  const running = options.running instanceof Set
    ? options.running
    : new Set(Array.isArray(options.running) ? options.running : []);
  const confirmedEverything = options.running === undefined && Boolean(options.confirmedRunning);

  return withRecordLock((record) => {
    const now = options.now || new Date().toISOString();
    let changed = false;
    for (const resource of resources) {
      const entry = record.resources[resource];
      if (!isSameConversation(entry, identity)) continue;
      // A turn ended, so the conversation is alive. True of every turn, including
      // one spent entirely on code, and it is what stops a conversation that
      // installed the app and went back to the keyboard from losing the emulator
      // at thirty minutes. It does not hold the claim forever: the use clock below
      // still lapses at ninety, which is what frees a resource its holder has
      // genuinely finished with.
      entry.lastAliveAt = now;
      // Use only advances if a command was actually in flight against this
      // resource during the turn. The turn end is when that command returned, so
      // it is when use ended.
      if (entry.commandStartedAt) entry.lastSeenAt = now;
      entry.commandStartedAt = null;
      // A conversation that is active again is not orphaned, whatever SessionEnd
      // concluded earlier. Leaving the mark set meant a resumed conversation kept
      // refreshing an entry that everyone else still read as abandoned, so a
      // second conversation could adopt the emulator while the first believed it
      // still held it, which is the double-ownership this exists to prevent.
      if (entry.orphanedAt) entry.orphanedAt = null;
      if (confirmedEverything || running.has(resource)) {
        if (!entry.confirmedRunningAt) entry.confirmedRunningAt = now;
        // The launch finished, so the window that excused its absence is over.
        entry.startingAt = null;
      }
      if (options.observed) entry.observed = options.observed;
      changed = true;
    }
    return changed ? record : null;
  }, options);
}

function release(resources, identity, options = {}) {
  return withRecordLock((record) => {
    let changed = false;
    for (const resource of resources) {
      const entry = record.resources[resource];
      if (!entry) continue;
      if (resource === RESOURCES.METRO && !options.allowActiveDetachedMetroRelease && activeDetachedMetroStart(entry, options)) continue;
      if (!options.force && !isSameConversation(entry, identity)) continue;
      if (options.expectedEntries && Object.prototype.hasOwnProperty.call(options.expectedEntries, resource)
          && !isDeepStrictEqual(entry, options.expectedEntries[resource])) continue;
      if (options.requireMatchingWorktree
          && normalizeWorktreePath(entry.worktree) !== normalizeWorktreePath(identity.worktree)) {
        throw new Error(`Refusing ${resource} release from a different worktree.`);
      }
      // An entry whose session id is null has no owner to protect, and requiring
      // a holder match against it made those entries permanently unreleasable by
      // the documented recovery command.
      if (options.force && options.holder && entry.sessionId
        && !String(entry.sessionId).startsWith(options.holder)) continue;

      // A resource still running is marked orphaned rather than cleared. Clearing
      // it would let the next conversation adopt a live emulator believing nobody
      // ever had it; "left running by a conversation that ended" is the honest
      // answer and the one that lets a human decide what to do.
      if (options.stillRunning && options.stillRunning.includes(resource) && !options.force) {
        entry.orphanedAt = options.now || new Date().toISOString();
        // The conversation ended, so whatever it was running is not running now.
        entry.commandStartedAt = null;
        changed = true;
        continue;
      }
      record.resources[resource] = null;
      changed = true;
    }
    return changed ? record : null;
  }, options);
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

// How long after a conversation's last turn end its claims survive. This is the
// "is the holder still there at all" window, and it is short because the answer
// arrives every single turn.
const DEFAULT_STALE_MINUTES = 30;
// How long a claim survives with its holder alive but not touching the resource.
//
// Long, because an agent that installed the app and moved on to code is still
// using it in every sense that matters, and taking it away installs over what
// they are looking at. That argument covers all three: the tablet has a screen
// somebody is watching exactly as the emulator does, and a Metro server is being
// used by whatever is bundling against it whether or not anybody typed at it.
//
// One number for all three, and the cost falls hardest on the tablet, which is
// the only resource with no other release at all: a plugged-in device is never
// absent, so no probe can prove it free. An agent that runs one `adb logcat` and
// then writes code for two hours holds the tablet for the first ninety minutes of
// that, with nobody using it. That is the price of not taking hardware away from
// somebody mid-task, and it is bounded, reported by `npm run devices` with the
// holder named, and endable by the release command every refusal prints.
const DEFAULT_IDLE_MINUTES = 90;
const DEFAULT_BOOT_WINDOW_MINUTES = 20;
// How long a command may be believed to be still running without a turn end
// saying otherwise. Nothing renews this while a command runs, because nothing in
// the conversation executes during one, so it is a hard cap on how long a single
// command is protected as well as a bound on a conversation killed mid-command.
//
// It is a cliff, not a soft landing, and the number is chosen with that in mind.
// A command that runs past it has ended no turn either, so BOTH ordinary clocks
// lapsed long before (liveness at thirty minutes, use at ninety) and the claim is
// released outright while the command is still executing on the hardware. Two
// hours is set to exceed the longest real device command here, a release build
// followed by a cold emulator start. Lowering it below the longest command this
// repository actually runs hands the emulator to a second conversation in the
// middle of an instrumented suite, which is the incident this mark exists to
// prevent.
const DEFAULT_COMMAND_WINDOW_MINUTES = 120;

// Overrides are bounded. Without a ceiling, one absurd value turned a window
// into effectively forever: a boot window of a few million minutes made every
// not-running resource permanently unclaimable, and nothing else would ever have
// released it, since a launch window is precisely the state in which proof that
// nothing is listening does not free the claim.
const MAX_WINDOW_MINUTES = 24 * 60;

function minutesFromEnv(env, name, fallback) {
  const parsed = Number.parseInt(String((env || {})[name] ?? ''), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, MAX_WINDOW_MINUTES);
}

/**
 * The windows actually in force, after the environment has had its say.
 *
 * Anything that shows a window to a human reads it from here. Printing the
 * defaults instead was wrong in the one situation where a reader most needs the
 * truth: somebody who set an override and is trying to work out why a claim did
 * or did not expire.
 */
function configuredWindows(env = process.env) {
  return {
    staleMinutes: minutesFromEnv(env, 'STFUAI_DEVICE_STALE_MINUTES', DEFAULT_STALE_MINUTES),
    idleMinutes: minutesFromEnv(env, 'STFUAI_DEVICE_IDLE_MINUTES', DEFAULT_IDLE_MINUTES),
    bootWindowMinutes: minutesFromEnv(env, 'STFUAI_DEVICE_BOOT_WINDOW_MINUTES', DEFAULT_BOOT_WINDOW_MINUTES),
    commandWindowMinutes: minutesFromEnv(env, 'STFUAI_DEVICE_COMMAND_WINDOW_MINUTES', DEFAULT_COMMAND_WINDOW_MINUTES),
  };
}

function resourceIsRunning(reality, resource) {
  const state = reality && reality[resource];
  if (!state) return false;
  return resource === RESOURCES.METRO ? Boolean(state.serving) : Boolean(state.running);
}

/**
 * Whether anything looked at this resource at all.
 *
 * A resource that is never probed reports `running: false` because there is no
 * other value to report, and every caller that read that as "nothing is running"
 * was stating a fact nobody established. The three probed resources carry no
 * `probed` flag, so the default here is true and they are unaffected.
 *
 * This is a different question from `indeterminate`, and the difference decides
 * which sentence a report may print. Indeterminate means a probe ran and could
 * not tell. Unprobed means none ran.
 */
function resourceIsProbed(reality, resource) {
  const state = reality && reality[resource];
  if (!state) return false;
  return state.probed !== false;
}

/**
 * Whether this resource might be running right now.
 *
 * The Stop-hook reminder reads this rather than `resourceIsRunning`, because it
 * exists to stop a conversation walking away from a booted device and for an
 * unprobed resource `resourceIsRunning` is false by construction, which made the
 * reminder unreachable for the simulator.
 *
 * Probed-but-indeterminate is deliberately NOT included. A one-off adb timeout
 * would otherwise put a reminder about running hardware in front of the owner
 * for an emulator that is not running, on a path with no way to check. Unprobed
 * is a permanent property of the resource; indeterminate is a transient property
 * of one probe, and they earn different answers.
 *
 * That is why the end-of-conversation orphan mark does NOT read this predicate.
 * It reads the negation of `resourceProvedFree`, which includes the indeterminate
 * state, because a mark nobody is blocked by costs less than a clean slate in
 * front of a device that may still be up. Two consumers, two cost profiles, two
 * predicates.
 *
 * Anything asserting observed fact keeps using `resourceIsRunning`: `claim`'s
 * `running` set drives confirmedRunning, which stamps a timestamp saying the
 * hardware WAS seen.
 */
function resourceMayBeRunning(reality, resource) {
  if (resourceIsRunning(reality, resource)) return true;
  return !resourceIsProbed(reality, resource);
}

/**
 * Whether a probe POSITIVELY established that nothing is there.
 *
 * The distinction this draws is the whole design. A refused connection is proof
 * of absence; a socket that accepts and then says nothing is not evidence of
 * anything at all. Only the first releases another conversation's claim.
 *
 * The earlier design had this backwards, treating reality as the gate and the
 * record as mere attribution, and it cost four rounds of repairs that each
 * created the opposite failure. Reality can prove a resource is running and it
 * can prove nothing is listening, but it cannot prove a conversation is not
 * about to use hardware, which is exactly the question a gate has to answer.
 * The record answers that; reality is what proves the record obsolete.
 */
function resourceProvedFree(reality, resource) {
  const state = reality && reality[resource];
  if (!state) return false;
  if (state.indeterminate) return false;
  return !resourceIsRunning(reality, resource);
}

/**
 * Whether a claim has gone quiet long enough to be ignored.
 *
 * For the emulator and Metro this is a backstop, because a probe can prove those
 * gone: once nothing is listening, the claim stops standing in anyone's way.
 *
 * For the physical device it is the PRIMARY mechanism, and the reason it has to
 * exist. A test device is plugged in or paired over wireless adb permanently, so
 * "is it present" is true whether or not anybody is using it, which means no
 * probe can ever prove it free. Without a staleness rule a conversation that
 * claimed the tablet and then crashed would hold it until the machine rebooted.
 *
 * It is the primary mechanism for the iOS Simulator as well, and for a different
 * reason: that resource is never probed at all, so its state is permanently
 * indeterminate and resourceProvedFree can never answer yes for it. See
 * probeReality. The clocks need no special case for either one; they read the
 * record, not the hardware.
 *
 * Two windows, one per clock, and a claim is stale when EITHER has lapsed:
 *
 *   the conversation is gone   no turn end in STFUAI_DEVICE_STALE_MINUTES
 *   the holder moved on        no use in STFUAI_DEVICE_IDLE_MINUTES
 *
 * The first is short because the answer arrives every turn. The second is long
 * because an agent that installed the app and went back to writing code is still
 * using the emulator in the only sense that matters, and a single window forced
 * a choice between holding the tablet forever and taking a running emulator out
 * from under the conversation that was looking at it.
 */
function isEntryStale(entry, options = {}) {
  const reasons = staleReasons(entry, options);
  return reasons.conversationGone || reasons.holderMovedOn;
}

/**
 * WHICH window lapsed, since the two mean different things to a reader.
 *
 * Split out because the report needs the answer and had been deriving its own,
 * comparing a rounded age against a hardcoded constant while the decision
 * compared an exact age against an environment-configurable one. They disagreed
 * for half a minute either side of the boundary at the defaults, and disagreed
 * outright whenever a window was overridden, so the note explained a claim as
 * released for a reason that was not the one that released it.
 */
function staleReasons(entry, options = {}) {
  const lapsed = { conversationGone: true, holderMovedOn: true };
  if (!entry) return lapsed;
  // A command still running is proof the holder is neither gone nor idle, which
  // is the only thing staleness is trying to detect. Without this the window
  // expires DURING the longest and most collision-prone operations in the repo,
  // and the emulator running an instrumented suite gets handed to somebody else
  // while the suite is still executing on it.
  if (hasCommandInFlight(entry, options)) return { conversationGone: false, holderMovedOn: false };
  const env = options.env || process.env;
  const now = options.now ? Date.parse(options.now) : Date.now();
  if (!Number.isFinite(now)) return lapsed;
  // lastAliveAt is absent from an entry written before this field existed, since
  // the record file outlives the version that wrote it. Falling back to the use
  // clock reproduces the old single-window behavior for such an entry rather than
  // reading the missing field as never-alive, which would have expired every
  // claim on the machine the moment this shipped.
  //
  // A field present but UNPARSEABLE is a different case and not the same answer:
  // a truthy string wins the chain, so `lastAliveAt: "yesterday"` reads as lapsed
  // where a missing one would have fallen through to a fresh use clock and read
  // as live. Releasing is the safe direction for a record nobody can parse, so
  // this is left as it is rather than fixed, but the two paths do not agree.
  const conversationGone = windowLapsed(
    now,
    Date.parse(entry.lastAliveAt || entry.lastSeenAt || entry.claimedAt || ''),
    minutesFromEnv(env, 'STFUAI_DEVICE_STALE_MINUTES', DEFAULT_STALE_MINUTES),
  );
  const holderMovedOn = windowLapsed(
    now,
    Date.parse(entry.lastSeenAt || entry.claimedAt || ''),
    minutesFromEnv(env, 'STFUAI_DEVICE_IDLE_MINUTES', DEFAULT_IDLE_MINUTES),
  );
  return { conversationGone, holderMovedOn };
}

/**
 * Whether `at` is older than `minutes`, treating nonsense as lapsed.
 *
 * An unreadable or future timestamp counts as lapsed. An earlier version only
 * CLAIMED to handle a future one: `now - at` goes negative, which is never
 * greater than the window, so the entry stayed fresh forever. On the physical
 * device, where no probe can ever prove the resource free and this is the only
 * expiry there is, that locked every other conversation out until somebody
 * deleted the file by hand, and one backward clock step (an NTP correction, a
 * resumed VM snapshot, a daylight-saving misconfiguration) was enough to reach
 * it.
 *
 * Note what that means together with the two windows, which treat the same
 * nonsense as "no window" rather than "lapsed". They do NOT balance each other:
 * under a backward clock step past the skew tolerance, all three point the same
 * way, and every claim on the machine becomes takeable in the same instant,
 * including one with a suite running and one mid-boot.
 *
 * That direction is chosen rather than tolerated. The alternative is holding
 * every claim through a clock the module cannot reason about, and a wedge that
 * needs a human to delete a file is the one outcome worse than a collision here.
 * A step back is rare, transient, and self-healing: the holder's next command
 * rewrites its timestamps against the new clock, and the conversation that takes
 * a resource in the meantime is told whose it was and how long ago.
 */
function windowLapsed(nowMs, atMs, minutes) {
  if (!Number.isFinite(atMs)) return true;
  const age = nowMs - atMs;
  if (age < -CLOCK_SKEW_TOLERANCE_MS) return true;
  return age > minutes * 60000;
}

/**
 * The live claim standing in this conversation's way, or null.
 *
 * One rule, used in two places on purpose: decide() reaches a verdict with it,
 * and claim() applies it again under the record lock so the verdict is still
 * true at the moment of writing. If those two ever disagree, the gate decides
 * one thing and records another.
 *
 * Three ways a claim stops standing in the way, and all three are proof of
 * something rather than an absence of evidence:
 *
 *   orphaned    its conversation positively ended
 *   stale       its heartbeat lapsed, so the conversation is gone or idle
 *   provedFree  a probe positively established nothing is listening
 *
 * A probe that could not answer is none of those, so it changes nothing. That
 * is the whole rule, and it replaced an uncertainty model whose every
 * configuration either refused work nobody was doing or handed out hardware
 * somebody was holding.
 */
function claimBlockedBy(entry, identity, provedFree, options = {}, running = false) {
  if (entry?.detachedMetroStart && !isSameConversation(entry, identity)) {
    if (activeDetachedMetroStart(entry, options)) return { entry, reason: 'launch-in-flight' };
    // A vacancy proof can retire an expired, unrenewed pre-permit claim without
    // waiting for the general command or boot windows that surrounded its start.
    if (provedFree && !running && !entry.detachedMetroStart.renewed) return null;
  }
  // A missing claim does not make a running emulator available. Check this
  // again under the record lock so a released claim cannot become a takeover.
  if (!entry && running) return { entry: null, reason: 'unclaimed-running' };
  const abandoned = Boolean(entry && entry.orphanedAt);
  const live = (!entry || abandoned || isEntryStale(entry, options)) ? null : entry;
  if (!live) return null;
  if (isSameConversation(live, identity)) return null;
  // Only PROOF releases a live claim. `provedFree` means a probe positively
  // established that nothing is listening, which is the one thing that shows the
  // holder is done. Silence establishes nothing and therefore releases nothing.
  //
  // The one exception, and it is narrow on purpose: a conversation that is
  // STARTING something has legitimately not got it running yet, so "nothing is
  // listening" is the expected state for a minute or two rather than evidence it
  // finished. Without this, two conversations both launch the emulator, because
  // the first one's claim is released by the very absence its own launch is
  // about to end.
  //
  // An earlier version gave this window to EVERY claim rather than only to
  // launches, and an ordinary `adb shell` then reserved a device for twenty
  // minutes. The window belongs to the act that justifies it.
  //
  // A command still running is the second act that justifies it, for the same
  // reason and with the same shape. `-Mode runRelease` shuts the emulator down,
  // spends half an hour building, and cold-starts it again; for most of that the
  // emulator is deliberately absent. Reading that absence as proof the holder
  // finished handed the emulator away mid-build.
  const inFlight = hasCommandInFlight(live, options);
  const launching = isStartingWithinBootWindow(live, options);
  if (provedFree && !inFlight && !launching) return null;
  // The reason has to be true of the refusal being issued, not merely of the
  // entry's history. `startingAt` is never cleared on a launch that failed, so
  // reading the label off it alone told a conversation hours later that a launch
  // was "still in flight, which is why nothing is listening yet" while the
  // emulator sat there running.
  // Both windows explain an ABSENCE, so both may only be named when the resource
  // is actually absent. Naming the launch window unconditionally told a second
  // conversation that a launch was "still in flight, which is why nothing is
  // listening yet" while its own probe had just watched the emulator answer: the
  // window is still what refuses, but it is not the honest reason for refusing.
  // The previous round guarded the command window this way and left its sibling
  // one line above unguarded.
  if (provedFree && launching) return { entry: live, reason: 'launch-in-flight' };
  if (provedFree && inFlight) return { entry: live, reason: 'command-in-flight' };
  return { entry: live, reason: 'held-by-another-conversation' };
}

/**
 * Whether the holder is inside a command against this resource right now.
 *
 * Bounded, like every other window here, because an unbounded one is a deadlock
 * waiting for a killed conversation. Both ordinary exits clear the mark long
 * before the ceiling: the Stop hook at every turn end, and SessionEnd when the
 * conversation closes. Reaching the ceiling means the conversation was killed
 * outright mid-command, and `npm run devices` reports it with the release
 * command ready to run.
 */
function hasCommandInFlight(entry, options = {}) {
  if (!entry || !entry.commandStartedAt) return false;
  const windowMs = minutesFromEnv(
    options.env || process.env,
    'STFUAI_DEVICE_COMMAND_WINDOW_MINUTES',
    DEFAULT_COMMAND_WINDOW_MINUTES,
  ) * 60000;
  const now = options.now ? Date.parse(options.now) : Date.now();
  const started = Date.parse(entry.commandStartedAt);
  if (!Number.isFinite(now) || !Number.isFinite(started)) return false;
  const age = now - started;
  // A future timestamp is a broken clock, not a command that runs forever.
  if (age < -CLOCK_SKEW_TOLERANCE_MS) return false;
  return age <= windowMs;
}

/**
 * Why a claim still stands, in one sentence, and what would release it.
 *
 * It lives here, beside the rule, rather than in the reporting tool, because it
 * is a restatement of `claimBlockedBy` and the two drifted the moment they were
 * apart: the report named two of the three reasons a claim can hold and asserted
 * one of them for the third, so a wedged adb port produced a sentence about a
 * launch nobody had started.
 *
 * THE REASON CLAUSE FOLLOWS `claimBlockedBy`'S ORDER, and it has to stay that
 * way. In particular both windows sit BELOW the `provedFree` check, exactly as
 * they do there, because both of them explain an ABSENCE and neither may be named
 * unless a probe established one. Ordering them above it produced the original
 * defect in a narrower form: an entry that happened to carry `startingAt` was
 * explained as a launch in progress while the probe that would have proved it
 * absent had never answered.
 *
 * THE RELEASE CLAUSE DOES NOT FOLLOW THAT ORDER, and conflating the two is the
 * other half of the same mistake. It names every constraint that has to lift, not
 * the first or the nearest one, because more than one can stand at once and each
 * simplification here has produced a false sentence:
 *
 *   naming the clocks alone      promised a release that could not arrive, since
 *                                a command in flight suspends both of them
 *   naming the command alone     promised one that releases nothing, since where
 *                                no probe proved the resource absent the claim
 *                                outlives the command
 *
 * A launch, meanwhile, does not free anything by coming up: once the resource is
 * running, no probe can prove it absent and the refusal becomes unconditional.
 *
 * TWO THINGS IT DELIBERATELY DOES NOT DO. It never claims to be exhaustive about
 * release: a claim held only because no probe could answer also frees the moment
 * one positively can, and the clause names the guaranteed bound instead. And it
 * takes no identity, so it cannot say "this one is yours" the way `claimBlockedBy`
 * can; the only caller is a command-line report with no conversation of its own,
 * so there is no identity to pass it.
 */
function describeHold(entry, reality, resource, options = {}) {
  if (resource === RESOURCES.METRO && activeDetachedMetroStart(entry, options)) {
    return entry.detachedMetroStart.permitted === true
      ? 'A detached Metro start has permission to create its CLI. The reservation holds until the launcher confirms readiness or safe shutdown.'
      : 'A detached Metro start is waiting for permission to create its CLI. The reservation expires after ten minutes if permission is never granted.';
  }
  if (resource === RESOURCES.METRO && entry?.detachedMetroStart && !entry.detachedMetroStart.renewed
      && resourceProvedFree(reality, resource)) {
    return 'The detached startup reservation expired before a permit was issued. The probe confirmed vacancy, so another session can take Metro.';
  }
  if (runningResourceRequiresOwner(resource, resourceIsRunning(reality, resource))) {
    return 'It is running. Other conversations must wait for confirmed shutdown; expired clocks or an ended session do not authorize takeover.';
  }
  if (resource === RESOURCES.METRO && !resourceIsProbed(reality, resource)) {
    return 'The reserved Metro port is unknown. Verify its actual port and confirmed shutdown before releasing the reservation.';
  }
  if (!entry) return 'Nobody has claimed it.';
  if (entry.orphanedAt) return 'That conversation ended. The next command takes it.';
  if (isEntryStale(entry, options)) return 'That claim has gone quiet. The next command takes it.';

  const windows = configuredWindows(options.env || process.env);
  const inFlight = hasCommandInFlight(entry, options);
  const launching = isStartingWithinBootWindow(entry, options);
  const provedFree = resourceProvedFree(reality, resource);

  // WHY it is held and WHEN it frees up are two different questions, and one
  // clause each. Answering them together is what produced every wrong sentence
  // this function has shipped.
  //
  // The why clause obeys `claimBlockedBy`'s order: a window explains an ABSENCE,
  // so neither may be named unless a probe established one.
  //
  // The unprobed branch is separate from the indeterminate one for the same
  // reason `resourceIsProbed` exists: "no probe could establish" describes a
  // probe that ran and came back empty, and for this resource none ran at all.
  const why = provedFree
    ? null
    : (resourceIsRunning(reality, resource)
      ? 'It is running and that conversation holds it'
      : (resourceIsProbed(reality, resource)
        ? 'No probe could establish that nothing is listening, so the claim holds'
        : (resource === RESOURCES.IOS_DEVICE
          ? 'The Apple device service is not running, so nothing can see the iPhone and the claim holds'
          : 'Nothing probes this resource, so no probe can release the claim')));

  // The when clause does not follow that order, and it is not one constraint but
  // whichever combination actually has to lift. Both mistakes have now been made
  // here in opposite directions.
  //
  // Naming the clocks while a command was in flight promised a release that could
  // not arrive, because a command in flight suspends both clocks; a reader who
  // waited out the thirty minutes got the same sentence back. Naming the
  // command's end instead was worse, because in every state where a probe did not
  // prove the resource absent the command ending releases nothing: the resource
  // is still there, still unprobeable, and the claim still stands. So the two are
  // composed rather than chosen between.
  const clocks = `its heartbeat lapses (${windows.staleMinutes}m) or it goes `
    + `${windows.idleMinutes}m without touching this`;
  const commandEnds = 'the command it is inside ends '
    + `(at the latest once that command passes ${windows.commandWindowMinutes}m)`;

  if (why) {
    // Nothing proved the resource absent, so only the clocks can release it, and
    // they cannot even start while a command is in flight.
    return inFlight ? `${why} until ${commandEnds}, and then ${clocks}.` : `${why} until ${clocks}.`;
  }
  if (launching) {
    // The window has to expire AND any command has to end: while either stands,
    // the absence a probe just established goes on being excused.
    return 'That conversation is still starting it, and nothing is listening yet, so the claim holds '
      + `until the launch window expires ${windows.bootWindowMinutes}m after the launch began`
      + (inFlight ? `, and ${commandEnds}.` : '.');
  }
  if (inFlight) {
    // The one state where a command ending really does release the claim: a probe
    // has proved the resource absent and nothing else is holding it.
    return `That conversation is inside a device command, so the claim holds until ${commandEnds}.`;
  }
  return 'The next command takes it. No action needed.';
}

/**
 * Whether a claim is a launch that has not had time to come up yet.
 *
 * Only ever true for an entry written by a command that starts the resource,
 * and only until a probe confirms it running or the window expires. Both exits
 * matter: the first is the normal case and the second bounds a launch that
 * failed, so a crashed build cannot reserve the emulator indefinitely.
 */
function isStartingWithinBootWindow(entry, options = {}) {
  if (!entry || !entry.startingAt || entry.confirmedRunningAt) return false;
  const windowMs = minutesFromEnv(
    options.env || process.env,
    'STFUAI_DEVICE_BOOT_WINDOW_MINUTES',
    DEFAULT_BOOT_WINDOW_MINUTES,
  ) * 60000;
  const now = options.now ? Date.parse(options.now) : Date.now();
  const started = Date.parse(entry.startingAt);
  if (!Number.isFinite(started)) return false;
  const age = now - started;
  // A future timestamp is a broken clock, not an eternally fresh launch.
  if (age < -CLOCK_SKEW_TOLERANCE_MS) return false;
  return age <= windowMs;
}

/**
 * Whether this command may proceed, and what to record if it does.
 *
 * Pure: it takes reality and the record as data and returns a verdict, so the
 * whole table is unit-testable without a device, a socket, or a hook harness.
 *
 * The record is what refuses; reality is what expires the record. Every
 * ownership rule is shared with claim() under the lock. The writer separately
 * requires current matching probe-port evidence before recording Metro use.
 */
function decide(input) {
  const { resources = [], identity = {}, record, reality } = input;
  const options = { env: input.env || process.env, now: input.now };
  const active = record || emptyRecord();
  const blocks = [];
  const adopted = [];

  for (const resource of resources) {
    const raw = active.resources[resource];
    const blocker = launcherOwnershipBlocker(resource, raw, identity, resourceIsRunning(reality, resource))
      || claimBlockedBy(raw, identity, resourceProvedFree(reality, resource), options, resource === RESOURCES.EMULATOR && resourceIsRunning(reality, resource));
    if (blocker) {
      blocks.push({ resource, entry: blocker.entry, reason: blocker.reason });
      continue;
    }
    // Nobody holds it and something is nonetheless running: the owner very
    // likely started it by hand. Worth saying out loud, because installing over
    // something they were looking at is the surprise this exists to prevent.
    //
    // Never said about this conversation's own entry, though. A claim of its own
    // that had gone idle produced a note telling it that it had taken the
    // emulator over from itself, and described that as somebody starting one by
    // hand.
    if (isSameConversation(raw, identity)) continue;
    const abandoned = Boolean(raw && raw.orphanedAt);
    const held = raw && !abandoned && !isEntryStale(raw, options);
    if (resourceIsRunning(reality, resource) && !held) {
      adopted.push({ resource, previous: raw || null, abandoned });
    }
  }

  return {
    allow: blocks.length === 0,
    blocks,
    adopted,
  };
}

module.exports = {
  ALL_RESOURCES,
  DEFAULT_COMMAND_WINDOW_MINUTES,
  DEFAULT_IDLE_MINUTES,
  DEFAULT_STALE_MINUTES,
  LOCK_STALE_MS,
  PROBE_TIMEOUT_MS,
  SOCKET_TIMEOUT_MS,
  RECORD_VERSION,
  RESOURCES,
  adbHostRequest,
  buildEntry,
  claim,
  settleDetachedMetroStart,
  configuredPorts,
  configuredWindows,
  decide,
  describeHold,
  emptyRecord,
  hasCommandInFlight,
  isEntryStale,
  isSameConversation,
  isStartingWithinBootWindow,
  resourceIsProbed,
  resourceIsRunning,
  resourceMayBeRunning,
  resourceProvedFree,
  staleReasons,
  metroProjectRootId,
  normalizeWorktreePath,
  worktreeRoot,
  parseAdbDeviceListing,
  parseUsbmuxDeviceList,
  probeAdbServer,
  probeEmulatorConsole,
  probeMetro,
  probeUsbmux,
  usbmuxTarget,
  probeReality,
  probeOwnedReality,
  probeRecordedReality,
  runningResourceRequiresOwner,
  readRecord,
  recordPath,
  refresh,
  release,
  withRecordLock,
  writeRecordAtomic,
};
