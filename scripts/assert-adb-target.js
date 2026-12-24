/**
 * Central exact-device safety boundary for ADB operations.
 *
 * Path resolution and target authorization are deliberately separate checks:
 * a valid adb.exe is not proof that the selected transport is the intended
 * device. Every mutating caller must pass through this module after resolving
 * ADB with resolve-adb.js.
 */

const { spawnSync } = require('node:child_process');
const { resolveAdbPath } = require('./resolve-adb.js');

/**
 * Observation only. Every guard below is skipped, so a caller that passes this
 * and then changes device state has bypassed the boundary rather than used it.
 */
const READ_ONLY = 'read-only';
/**
 * Something that only makes sense on a real phone: installing a local build,
 * pulling crash logs, capturing a touch stall. An emulator target is a mistake
 * for these, so it is refused rather than allowed.
 */
const PHYSICAL_MUTATION = 'physical-mutation';
/**
 * Emulator freely, physical device only with explicit authorization.
 *
 * [INSTRUMENTATION] and [MUTABLE_TEST_TARGET] name the same policy and take the
 * same branch. Two names because the policy is about which targets are
 * permissible rather than about what the caller is doing, and a script typing a
 * password into a focused field is not running instrumentation: refusing it with
 * "refusing instrumentation on physical device" would be a wrong sentence in the
 * one message that has to be read correctly.
 */
const INSTRUMENTATION = 'instrumentation';
/** See [INSTRUMENTATION]. Same policy, honest name for a non-test-runner caller. */
const MUTABLE_TEST_TARGET = 'mutable-test-target';
const EMULATOR_OR_AUTHORIZED_PHYSICAL = new Set([INSTRUMENTATION, MUTABLE_TEST_TARGET]);
const OPERATIONS = new Set([
  READ_ONLY,
  PHYSICAL_MUTATION,
  INSTRUMENTATION,
  MUTABLE_TEST_TARGET,
]);
const PERMANENTLY_READ_ONLY_MODEL = /\bPixel (?:10|11) Pro Fold\b/i;

function runAdb(adbPath, args, runner = spawnSync) {
  const result = runner(adbPath, args, {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = `${result.stdout || ''}${result.stderr || ''}`.trim();
    throw new Error(
      `ADB command failed (${args.join(' ')}) with exit code ${result.status}`
      + (detail ? `: ${detail}` : ''),
    );
  }
  return String(result.stdout || '').trim();
}

function onlineDeviceSerials(listing) {
  return String(listing)
    .split(/\r?\n/)
    .map((line) => line.trim().match(/^(\S+)\s+(\S+)(?:\s|$)/))
    .filter((match) => match && match[1] !== 'List' && match[2] === 'device')
    .map((match) => match[1]);
}

function inspectAdbTarget(options) {
  const adbPath = options.adbPath;
  const serial = String(options.serial || '').trim();
  const runner = options.runner || spawnSync;
  if (!adbPath) throw new Error('Exact ADB target inspection requires adbPath');
  if (!serial) throw new Error('Exact ADB target inspection requires a serial');

  const online = onlineDeviceSerials(runAdb(adbPath, ['devices'], runner));
  if (!online.includes(serial)) {
    throw new Error(
      `Requested ADB target ${serial} is not online in state device. `
      + `Online targets: ${online.length > 0 ? online.join(', ') : '(none)'}`,
    );
  }

  const model = runAdb(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.product.model'], runner);
  const marketName = runAdb(
    adbPath,
    ['-s', serial, 'shell', 'getprop', 'ro.product.marketname'],
    runner,
  );
  const qemu = runAdb(adbPath, ['-s', serial, 'shell', 'getprop', 'ro.kernel.qemu'], runner);
  const displayName = [model, marketName].filter(Boolean).join(' / ') || 'unknown model';
  const emulator = qemu === '1' || /^emulator-\d+$/.test(serial);

  return {
    serial,
    model: displayName,
    emulator,
    identityProven: emulator || Boolean(model || marketName),
    permanentlyReadOnly: PERMANENTLY_READ_ONLY_MODEL.test(displayName),
  };
}

function assertAdbTarget(options) {
  const operation = options.operation;
  if (!OPERATIONS.has(operation)) {
    throw new Error(`Unsupported ADB target operation: ${operation}`);
  }
  const target = inspectAdbTarget(options);
  if (operation === READ_ONLY) return target;

  if (!target.identityProven) {
    throw new Error(
      `Refusing ${operation} on physical target ${target.serial} because its model identity could not be proven.`,
    );
  }
  if (target.permanentlyReadOnly) {
    throw new Error(
      `Refusing ${operation} on ${target.model} (${target.serial}). `
      + 'The Pixel 10 Pro Fold and Pixel 11 Pro Fold are permanently read-only ADB targets.',
    );
  }
  if (operation === PHYSICAL_MUTATION && !options.allowPhysicalMutation) {
    throw new Error(
      `Refusing physical-device mutation on ${target.model} (${target.serial}) without explicit authorization.`,
    );
  }
  if (operation === PHYSICAL_MUTATION && target.emulator) {
    throw new Error(
      `Refusing physical-device mutation on emulator target ${target.serial}.`,
    );
  }
  if (
    EMULATOR_OR_AUTHORIZED_PHYSICAL.has(operation)
    && !target.emulator
    && !options.allowPhysicalMutation
  ) {
    throw new Error(
      `Refusing ${operation} on physical device ${target.model} (${target.serial}). `
      + 'Set STFUAI_MUTABLE_ANDROID_DEVICE=1 only for a dedicated mutable test device.',
    );
  }
  return target;
}

function parseCliArguments(argv) {
  const parsed = {
    requestedAdbPath: null,
    serial: null,
    operation: null,
    allowPhysicalMutation: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--adb-path') {
      parsed.requestedAdbPath = argv[++index];
      if (!parsed.requestedAdbPath) throw new Error('--adb-path requires a value');
    } else if (argument === '--serial') {
      parsed.serial = argv[++index];
      if (!parsed.serial) throw new Error('--serial requires a value');
    } else if (argument === '--operation') {
      parsed.operation = argv[++index];
      if (!parsed.operation) throw new Error('--operation requires a value');
    } else if (argument === '--allow-physical-mutation') {
      parsed.allowPhysicalMutation = true;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return parsed;
}

module.exports = {
  INSTRUMENTATION,
  MUTABLE_TEST_TARGET,
  PERMANENTLY_READ_ONLY_MODEL,
  PHYSICAL_MUTATION,
  READ_ONLY,
  assertAdbTarget,
  inspectAdbTarget,
  onlineDeviceSerials,
};

if (require.main === module) {
  try {
    const cli = parseCliArguments(process.argv.slice(2));
    const resolved = resolveAdbPath({ requestedPath: cli.requestedAdbPath });
    const target = assertAdbTarget({
      adbPath: resolved.path,
      serial: cli.serial,
      operation: cli.operation,
      allowPhysicalMutation: cli.allowPhysicalMutation,
    });
    process.stdout.write(`${JSON.stringify({ ...resolved, ...target })}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
