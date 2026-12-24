import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { classifyDeviceCommand } from './hooks/deviceCommandLib.mjs';

const require = createRequire(import.meta.url);
const deviceOwner = require('./dev-device-owner.js');
const { assertAdbTarget } = require('./assert-adb-target.js');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEV_DEVICES_CLI = path.join(REPO_ROOT, 'scripts', 'dev-devices.mjs');
const PRE_HOOK = path.join(REPO_ROOT, 'scripts', 'hooks', 'require-device-ownership.mjs');
const STOP_HOOK = path.join(REPO_ROOT, 'scripts', 'hooks', 'remind-device-ownership-on-stop.mjs');
const END_HOOK = path.join(REPO_ROOT, 'scripts', 'hooks', 'release-device-ownership-on-end.mjs');

let tempDir = '';

before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-device-tests-'));
});

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function tempFile(name) {
  return path.join(tempDir, `${name}-${Math.random().toString(16).slice(2)}`);
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

async function reservedFreePort() {
  const server = net.createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

async function startFakeAdbServer(devices = []) {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (buf.length < 4) return;
      const len = Number.parseInt(buf.slice(0, 4), 16);
      if (buf.length < 4 + len) return;
      const body = ['List of devices attached', ...devices.map(([s, st]) => `${s}\t${st}`)].join('\n') + '\n';
      socket.end(`OKAY${body.length.toString(16).padStart(4, '0')}${body}`);
    });
  });
  const port = await listen(server);
  return {
    port,
    get connections() { return connections; },
    close: () => closeServer(server),
  };
}

async function startFakeConsoleServer() {
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    socket.write('Android Console: type \'help\' for a list of commands\r\nOK\r\n');
    socket.end();
  });
  const port = await listen(server);
  return {
    port,
    get connections() { return connections; },
    close: () => closeServer(server),
  };
}

async function makeHarness({ emulatorAttached = false, physicalAttached = false, blockers = [] } = {}) {
  const devices = [];
  if (emulatorAttached) devices.push(['emulator-5554', 'device']);
  if (physicalAttached) devices.push(['TESTPHYS123', 'device']);

  const adb = await startFakeAdbServer(devices);
  const consoleServer = emulatorAttached ? await startFakeConsoleServer() : null;
  const consolePort = consoleServer ? consoleServer.port : await reservedFreePort();
  const metroPort = await reservedFreePort();
  const usbmuxPort = await reservedFreePort();

  const recordFile = `${tempFile('owner')}.json`;
  const blockersFile = `${tempFile('blockers')}.txt`;
  fs.writeFileSync(blockersFile, `${blockers.join('\n')}\n`, 'utf8');

  const env = {
    ...process.env,
    STFUAI_DEVICE_OWNER_FILE: recordFile,
    STFUAI_EMULATOR_BLOCKERS_FILE: blockersFile,
    STFUAI_ADB_SERVER_PORTS: String(adb.port),
    STFUAI_EMULATOR_CONSOLE_PORTS: String(consolePort),
    STFUAI_METRO_PORT: String(metroPort),
    STFUAI_USBMUX_PORT: String(usbmuxPort),
  };

  return {
    recordFile,
    blockersFile,
    adb,
    consoleServer,
    env,
    close: async () => {
      await adb.close();
      if (consoleServer) await consoleServer.close();
    },
  };
}

/**
 * Runs a child Node script asynchronously so fake loopback TCP servers running
 * in this test process stay responsive on the event loop.
 */
function runNode(script, args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: REPO_ROOT,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Timed out running ${path.basename(script)} ${args.join(' ')}`));
    }, 15000);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });

    if (input !== undefined) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

function parseHookJson(stdout) {
  const text = stdout.trim();
  return text ? JSON.parse(text) : null;
}

function currentNodeProcessName() {
  return path.basename(process.execPath).replace(/\.exe$/i, '');
}

describe('shared STFUAI ownership record interoperability', () => {
  it('preserves metro, ios-simulator, and ios-device claims when claiming and releasing emulator', () => {
    const file = `${tempFile('interop')}.json`;
    const seeded = {
      version: 1,
      resources: {
        emulator: null,
        'physical-device': null,
        metro: {
          sessionId: 'stfuai-metro-session',
          worktree: 'D:/VIBES/STFUAI-Podcasts-Mobile',
          observed: { metroPort: 8081 },
          claimedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastAliveAt: new Date().toISOString(),
        },
        'ios-simulator': {
          sessionId: 'stfuai-sim-session',
          worktree: 'D:/VIBES/STFUAI-Podcasts-Mobile',
          claimedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastAliveAt: new Date().toISOString(),
        },
        'ios-device': {
          sessionId: 'stfuai-iphone-session',
          worktree: 'D:/VIBES/STFUAI-Podcasts-Mobile',
          claimedAt: new Date().toISOString(),
          lastSeenAt: new Date().toISOString(),
          lastAliveAt: new Date().toISOString(),
        },
      },
    };
    fs.writeFileSync(file, JSON.stringify(seeded, null, 2), 'utf8');

    const claimed = deviceOwner.claim(
      ['emulator'],
      { sessionId: 'ast-session-1234', worktree: REPO_ROOT, purpose: 'testing' },
      { recordPath: file, provedFree: ['emulator'], running: [], starting: ['emulator'] },
    );
    assert.equal(claimed.acquired, true);
    assert.equal(claimed.lost.length, 0);

    const afterClaim = deviceOwner.readRecord({ recordPath: file });
    assert.equal(afterClaim.resources.emulator.sessionId, 'ast-session-1234');
    assert.equal(afterClaim.resources.metro.sessionId, 'stfuai-metro-session');
    assert.equal(afterClaim.resources['ios-simulator'].sessionId, 'stfuai-sim-session');
    assert.equal(afterClaim.resources['ios-device'].sessionId, 'stfuai-iphone-session');

    const released = deviceOwner.release(['emulator'], {}, { recordPath: file, force: true, holder: 'ast-session-1234' });
    assert.equal(released.acquired, true);

    const afterRelease = deviceOwner.readRecord({ recordPath: file });
    assert.equal(afterRelease.resources.emulator, null);
    assert.equal(afterRelease.resources.metro.sessionId, 'stfuai-metro-session');
    assert.equal(afterRelease.resources['ios-simulator'].sessionId, 'stfuai-sim-session');
    assert.equal(afterRelease.resources['ios-device'].sessionId, 'stfuai-iphone-session');
  });
});

describe('dev-devices.mjs CLI', () => {
  it('reports live emulator and physical reality in status --json', async () => {
    const harness = await makeHarness({ emulatorAttached: true, physicalAttached: true });
    try {
      const res = await runNode(DEV_DEVICES_CLI, ['status', '--json'], { env: harness.env });
      assert.equal(res.status, 0, res.stderr);
      const data = JSON.parse(res.stdout);
      assert.equal(data.reality.emulator.running, true);
      assert.deepEqual(data.reality.emulator.serials, ['emulator-5554']);
      assert.equal(data.reality['physical-device'].running, true);
      assert.deepEqual(data.reality['physical-device'].serials, ['TESTPHYS123']);
      assert.ok(data.findings.some((f) => f.includes('RUNNING but nobody has claimed it')));
    } finally {
      await harness.close();
    }
  });

  it('claims free emulator, allows same-holder renewal, refuses rival, and releases with matching holder', async () => {
    const harness = await makeHarness();
    try {
      const claim1 = await runNode(DEV_DEVICES_CLI, [
        'claim', '--resource', 'emulator', '--holder', 'holder-alpha-1', '--starting', '--purpose', 'unit test',
      ], { env: harness.env });
      assert.equal(claim1.status, 0, claim1.stderr);

      const renew = await runNode(DEV_DEVICES_CLI, [
        'claim', '--resource', 'emulator', '--holder', 'holder-alpha-1', '--purpose', 'renew',
      ], { env: harness.env });
      assert.equal(renew.status, 0, renew.stderr);

      const rival = await runNode(DEV_DEVICES_CLI, [
        'claim', '--resource', 'emulator', '--holder', 'holder-bravo-2', '--purpose', 'rival',
      ], { env: harness.env });
      assert.equal(rival.status, 1);
      assert.match(rival.stderr, /Cannot reserve shared test hardware/);

      const shortHolder = await runNode(DEV_DEVICES_CLI, [
        'release', '--resource', 'emulator', '--holder', 'hol',
      ], { env: harness.env });
      assert.equal(shortHolder.status, 1);

      const wrongHolder = await runNode(DEV_DEVICES_CLI, [
        'release', '--resource', 'emulator', '--holder', 'holder-bravo-2',
      ], { env: harness.env });
      assert.equal(wrongHolder.status, 1);

      const released = await runNode(DEV_DEVICES_CLI, [
        'release', '--resource', 'emulator', '--holder', 'holder-alpha-1',
      ], { env: harness.env });
      assert.equal(released.status, 0, released.stderr);
      assert.equal(deviceOwner.readRecord({ recordPath: harness.recordFile }).resources.emulator, null);
    } finally {
      await harness.close();
    }
  });

  it('refuses claiming an emulator that is running with no recorded owner', async () => {
    const harness = await makeHarness({ emulatorAttached: true });
    try {
      const res = await runNode(DEV_DEVICES_CLI, [
        'claim', '--resource', 'emulator', '--holder', 'holder-alpha-1',
      ], { env: harness.env });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /running-without-matching-owner|unclaimed-running/);
    } finally {
      await harness.close();
    }
  });

  it('refuses emulator --starting when a listed blocker process is running', async () => {
    const harness = await makeHarness({ blockers: [currentNodeProcessName()] });
    try {
      const res = await runNode(DEV_DEVICES_CLI, [
        'claim', '--resource', 'emulator', '--holder', 'holder-alpha-1', '--starting',
      ], { env: harness.env });
      assert.equal(res.status, 1);
      assert.match(res.stderr, /Refusing emulator start while/);
    } finally {
      await harness.close();
    }
  });

  it('warns when releasing a resource that is still running', async () => {
    const harness = await makeHarness({ emulatorAttached: true });
    try {
      const seeded = deviceOwner.claim(
        ['emulator'],
        { sessionId: 'holder-alpha-1', worktree: REPO_ROOT },
        { recordPath: harness.recordFile, confirmedRunning: true },
      );
      assert.equal(seeded.acquired, true);
      const released = await runNode(DEV_DEVICES_CLI, [
        'release', '--resource', 'emulator', '--holder', 'holder-alpha-1',
      ], { env: harness.env });
      assert.equal(released.status, 0, released.stderr);
      assert.match(released.stdout, /still RUNNING/);
    } finally {
      await harness.close();
    }
  });
});

describe('deviceCommandLib.mjs classification', () => {
  it('classifies read-only commands as touching nothing', () => {
    const inert = [
      'git status',
      'npm run test',
      'npm run lint',
      'npm run build-local-apk',
      'npm run devices',
      'npm run devices:adb',
      'adb devices',
      'adb -s emulator-5554 get-state',
      'node scripts/run-adb.js devices',
      'emulator -list-avds',
      'node scripts/run-gradle.js assembleDebug',
      'node scripts/run-gradle.js testDebugUnitTest',
      'node scripts/dev-devices.mjs status --json',
      'node scripts/assert-adb-target.js --serial emulator-5554 --operation mutable-test-target',
      'agent-device.cmd --help',
    ];
    for (const cmd of inert) {
      assert.deepEqual(classifyDeviceCommand(cmd).resources, [], `Expected inert: ${cmd}`);
    }
  });

  it('classifies mutating device commands to their exact targets', () => {
    assert.deepEqual(classifyDeviceCommand('adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('adb -s PHYSICAL123 shell id').resources, ['physical-device']);
    assert.deepEqual(classifyDeviceCommand('adb -e shell id').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('adb -d shell id').resources, ['physical-device']);
    assert.deepEqual(classifyDeviceCommand('adb shell id').resources, ['emulator', 'physical-device']);
    assert.deepEqual(classifyDeviceCommand('npm run install-apk').resources, ['emulator', 'physical-device']);
    assert.deepEqual(classifyDeviceCommand('npm run logcat -- -s emulator-5554').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('emulator -avd test_avd').starts, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('agent-device.cmd open com.vibes.autosilenttimer').starts, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('agent-device.cmd snapshot -i').resources, ['emulator']);
    assert.deepEqual(
      classifyDeviceCommand('powershell -NoProfile -Command "adb -s emulator-5554 install x.apk"').resources,
      ['emulator'],
    );
    assert.deepEqual(classifyDeviceCommand('sudo -u root adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('env -u FOO adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('env -C dir adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('timeout -k 5 30 adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('stdbuf -o L adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('echo $(adb -s emulator-5554 install app.apk)').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('echo `adb -s emulator-5554 install app.apk`').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('(adb -s emulator-5554 install app.apk)').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('npm --prefix . run install-apk').resources, ['emulator', 'physical-device']);
    assert.deepEqual(classifyDeviceCommand('npm -C . run install-apk').resources, ['emulator', 'physical-device']);
    assert.deepEqual(
      classifyDeviceCommand('node --max-old-space-size=4096 scripts/run-adb.js -s emulator-5554 install app.apk').resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('node --env-file=.env scripts/run-gradle.js installDebug').resources,
      ['emulator', 'physical-device'],
    );
    assert.deepEqual(classifyDeviceCommand('Start-Process adb -s emulator-5554 install app.apk').resources, ['emulator']);
    assert.deepEqual(
      classifyDeviceCommand('Start-Process -FilePath adb -ArgumentList "-s emulator-5554 install app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -WindowStyle Hidden -ArgumentList "-s emulator-5554 install app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process -FilePath "C:\\Program Files\\Android\\adb.exe" -ArgumentList "-s emulator-5554 install app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process -WorkingDirectory C:\\tmp adb -ArgumentList "-s emulator-5554 install app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "-s", "emulator-5554", "install", "app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "-s","emulator-5554","install","app.apk"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList @("-s", "emulator-5554", "install", "app.apk")', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList @("-s", "emulator-5554", "install", "app.apk") -Wait', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -S "adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env --split-string="adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -S "FOO=1 adb -s emulator-5554 install" app.apk', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -iS "adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -vS"adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -S "-u FOO adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -S "-C /tmp adb -s emulator-5554 install app.apk"', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('env -uSESSION_ID adb -s emulator-5554 install app.apk', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process bash -ArgumentList "-c`"adb -s emulator-5554 install app.apk`""', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "`"-s`" PHYS1 install app.apk"', { toolName: 'PowerShell' }).resources,
      ['physical-device'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "-s emulator-5554 `"devices`""', { toolName: 'PowerShell' }).resources,
      [],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "-s", "emulator-5554", "devices\nadb -s PHYS1 shell id"', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('(adb -s emulator-5554 shell "echo )")', { toolName: 'Bash' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('(adb -s emulator-5554 shell "echo `")")', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('(adb -s emulator-5554 shell "echo `"); echo hi")', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Write-Output "a`""; adb -s emulator-5554 install app.apk', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('Write-Output "a `"it\'s $(adb -s emulator-5554 install app.apk)`""', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(
      classifyDeviceCommand('echo "a`" && adb -s emulator-5554 install app.apk && echo `""', { toolName: 'PowerShell' }).resources,
      [],
    );
    assert.deepEqual(
      classifyDeviceCommand('Start-Process adb -ArgumentList "-s emulator-5554 shell `"echo a; adb -s PHYS1 install x.apk`""', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
    assert.deepEqual(classifyDeviceCommand('bash -ec "adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash -c"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash -ce"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash -o pipefail -c"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash -eo pipefail -c"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash +o pipefail -c"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    assert.deepEqual(classifyDeviceCommand('bash -- -c"adb -s emulator-5554 install app.apk"').resources, []);
    assert.deepEqual(classifyDeviceCommand('cmd /c"adb -s emulator-5554 install app.apk"').resources, ['emulator']);
    if (process.platform === 'win32') {
      assert.deepEqual(
        classifyDeviceCommand('C:\\Android\\Sdk\\platform-tools\\adb.exe -s emulator-5554 install app.apk', { toolName: 'shell_command' }).resources,
        ['emulator'],
      );
      assert.deepEqual(
        classifyDeviceCommand('node scripts\\run-adb.js -s emulator-5554 install app.apk', { toolName: 'shell_command' }).resources,
        ['emulator'],
      );
      assert.deepEqual(
        classifyDeviceCommand('.\\gradlew.bat installDebug', { toolName: 'shell_command' }).resources,
        ['emulator', 'physical-device'],
      );
      assert.deepEqual(
        classifyDeviceCommand('echo "foo\\" ; adb -s emulator-5554 install app.apk', { toolName: 'shell_command' }).resources,
        ['emulator'],
      );
    }
    assert.deepEqual(
      classifyDeviceCommand('C:\\Android\\Sdk\\platform-tools\\adb.exe -s emulator-5554 install app.apk', { toolName: 'PowerShell' }).resources,
      ['emulator'],
    );
  });
});

describe('lifecycle hooks', () => {
  it('opens zero sockets for non-device commands in PreToolUse', async () => {
    const harness = await makeHarness();
    try {
      const payload = JSON.stringify({
        tool_name: 'Bash',
        session_id: 'hook-session-1',
        tool_input: { command: 'npm run build-local-apk' },
      });
      const res = await runNode(PRE_HOOK, [], { env: harness.env, input: payload });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), '');
      assert.equal(harness.adb.connections, 0);
    } finally {
      await harness.close();
    }
  });

  it('claims when free, denies rival, denies unclaimed-running, and denies blocker starts', async () => {
    const harness = await makeHarness();
    try {
      const alpha = await runNode(PRE_HOOK, [], {
        env: harness.env,
        input: JSON.stringify({
          tool_name: 'Bash',
          session_id: 'hook-alpha-1111',
          cwd: REPO_ROOT,
          tool_input: { command: 'adb -s emulator-5554 install app.apk' },
        }),
      });
      assert.equal(alpha.status, 0);
      assert.equal(deviceOwner.readRecord({ recordPath: harness.recordFile }).resources.emulator.sessionId, 'hook-alpha-1111');

      const rival = await runNode(PRE_HOOK, [], {
        env: harness.env,
        input: JSON.stringify({
          tool_name: 'Bash',
          session_id: 'hook-bravo-2222',
          cwd: REPO_ROOT,
          tool_input: { command: 'adb -s emulator-5554 shell id' },
        }),
      });
      const decision = parseHookJson(rival.stdout);
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      await harness.close();
    }

    const busy = await makeHarness({ emulatorAttached: true });
    try {
      const res = await runNode(PRE_HOOK, [], {
        env: busy.env,
        input: JSON.stringify({
          tool_name: 'Bash',
          session_id: 'hook-alpha-1111',
          cwd: REPO_ROOT,
          tool_input: { command: 'adb -s emulator-5554 shell id' },
        }),
      });
      assert.equal(parseHookJson(res.stdout).hookSpecificOutput.permissionDecision, 'deny');
    } finally {
      await busy.close();
    }

    const blocked = await makeHarness({ blockers: [currentNodeProcessName()] });
    try {
      const res = await runNode(PRE_HOOK, [], {
        env: blocked.env,
        input: JSON.stringify({
          tool_name: 'Bash',
          session_id: 'hook-alpha-1111',
          cwd: REPO_ROOT,
          tool_input: { command: 'emulator -avd test_avd' },
        }),
      });
      const decision = parseHookJson(res.stdout);
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(decision.hookSpecificOutput.permissionDecisionReason, /Emulator start blocked/);
    } finally {
      await blocked.close();
    }
  });

  it('refreshes heartbeat and reminds at most once on Stop while running', async () => {
    const harness = await makeHarness({ emulatorAttached: true });
    const sessionId = `stop-session-${Date.now()}`;
    const digest = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
    const counterPath = path.join(os.tmpdir(), `auto-silent-timer-device-stop-${digest}.json`);
    try {
      const seeded = deviceOwner.claim(
        ['emulator'],
        { sessionId, worktree: REPO_ROOT },
        { recordPath: harness.recordFile, commandInFlight: true, confirmedRunning: true },
      );
      assert.equal(seeded.acquired, true);

      const first = await runNode(STOP_HOOK, [], {
        env: harness.env,
        input: JSON.stringify({ session_id: sessionId, stop_hook_active: false }),
      });
      assert.equal(first.status, 0);
      assert.equal(parseHookJson(first.stdout).decision, 'block');
      const refreshed = deviceOwner.readRecord({ recordPath: harness.recordFile }).resources.emulator;
      assert.equal(refreshed.commandStartedAt, null);

      const second = await runNode(STOP_HOOK, [], {
        env: harness.env,
        input: JSON.stringify({ session_id: sessionId, stop_hook_active: false }),
      });
      assert.equal(second.stdout.trim(), '');

      const active = await runNode(STOP_HOOK, [], {
        env: harness.env,
        input: JSON.stringify({ session_id: sessionId, stop_hook_active: true }),
      });
      assert.equal(active.stdout.trim(), '');
    } finally {
      fs.rmSync(counterPath, { force: true });
      await harness.close();
    }
  });

  it('releases confirmed-free claims and marks running claims orphaned on SessionEnd', async () => {
    const freeHarness = await makeHarness();
    try {
      deviceOwner.claim(
        ['emulator'],
        { sessionId: 'end-free-1111', worktree: REPO_ROOT },
        { recordPath: freeHarness.recordFile, running: [], provedFree: ['emulator'] },
      );
      const res = await runNode(END_HOOK, [], {
        env: freeHarness.env,
        input: JSON.stringify({ session_id: 'end-free-1111' }),
      });
      assert.equal(res.status, 0);
      assert.equal(deviceOwner.readRecord({ recordPath: freeHarness.recordFile }).resources.emulator, null);
    } finally {
      await freeHarness.close();
    }

    const busyHarness = await makeHarness({ emulatorAttached: true });
    try {
      const seeded = deviceOwner.claim(
        ['emulator'],
        { sessionId: 'end-busy-2222', worktree: REPO_ROOT },
        { recordPath: busyHarness.recordFile, confirmedRunning: true },
      );
      assert.equal(seeded.acquired, true);
      const res = await runNode(END_HOOK, [], {
        env: busyHarness.env,
        input: JSON.stringify({ session_id: 'end-busy-2222' }),
      });
      assert.equal(res.status, 0);
      const entry = deviceOwner.readRecord({ recordPath: busyHarness.recordFile }).resources.emulator;
      assert.ok(entry.orphanedAt);
      assert.equal(entry.sessionId, 'end-busy-2222');
    } finally {
      await busyHarness.close();
    }
  });
});

describe('assert-adb-target.js personal-phone protection', () => {
  function fakeRunner(propsBySerial) {
    return (_adb, args) => {
      if (args[0] === 'devices') {
        const lines = ['List of devices attached', ...Object.keys(propsBySerial).map((s) => `${s}\tdevice`)];
        return { status: 0, stdout: `${lines.join('\n')}\n`, stderr: '' };
      }
      if (args[0] === '-s' && args[2] === 'shell' && args[3] === 'getprop') {
        const value = propsBySerial[args[1]]?.[args[4]] || '';
        return { status: 0, stdout: `${value}\n`, stderr: '' };
      }
      return { status: 1, stdout: '', stderr: 'unexpected args' };
    };
  }

  it('allows emulators and refuses Pixel 10 Pro Fold, Pixel 11 Pro Fold, and unauthorized phones', () => {
    const runner = fakeRunner({
      'emulator-5554': { 'ro.product.model': 'sdk_gphone64_x86_64', 'ro.product.marketname': '', 'ro.kernel.qemu': '1' },
      fold10: { 'ro.product.model': 'GP4BC', 'ro.product.marketname': 'Pixel 10 Pro Fold', 'ro.kernel.qemu': '0' },
      fold11: { 'ro.product.model': 'GXYZ1', 'ro.product.marketname': 'Pixel 11 Pro Fold', 'ro.kernel.qemu': '0' },
      other: { 'ro.product.model': 'Pixel 8', 'ro.product.marketname': 'Pixel 8', 'ro.kernel.qemu': '0' },
    });

    const emu = assertAdbTarget({ adbPath: 'adb', serial: 'emulator-5554', operation: 'mutable-test-target', runner });
    assert.equal(emu.emulator, true);

    assert.throws(
      () => assertAdbTarget({ adbPath: 'adb', serial: 'fold10', operation: 'mutable-test-target', runner }),
      /permanently read-only/,
    );
    assert.throws(
      () => assertAdbTarget({ adbPath: 'adb', serial: 'fold11', operation: 'mutable-test-target', runner }),
      /permanently read-only/,
    );
    assert.throws(
      () => assertAdbTarget({ adbPath: 'adb', serial: 'other', operation: 'mutable-test-target', runner }),
      /Refusing mutable-test-target on physical device/,
    );
  });
});
