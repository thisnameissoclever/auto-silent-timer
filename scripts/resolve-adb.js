/**
 * Resolve Android Debug Bridge without relying on the calling shell's PATH.
 *
 * This file is the single source of truth for ADB discovery. It is CommonJS so
 * PowerShell entry points can invoke it and Node scripts can require it.
 *
 * Usage:
 *   const { resolveAdbPath } = require('./scripts/resolve-adb');
 *   node scripts/resolve-adb.js
 *   node scripts/resolve-adb.js --json
 *   node scripts/resolve-adb.js --path C:\Android\platform-tools\adb.exe
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const OVERRIDE_ENV_VAR = 'STFUAI_ADB_PATH';

/**
 * The SDK directory that holds adb, spelled once, here.
 *
 * __tests__/scripts/adbResolutionContract.test.ts refuses a quoted `platform-tools` segment in
 * any file but this one, so that no ADB path is assembled where the override, the PATHEXT
 * rules and the permission checks do not apply. Callers that need the name for something else,
 * such as resolve-android-sdk.js listing the directories that prove a root is an SDK, import
 * it instead of writing the literal.
 */
const PLATFORM_TOOLS_DIRECTORY = 'platform-tools';

function executableName(platform) {
  return platform === 'win32' ? 'adb.exe' : 'adb';
}

/**
 * One environment variable, read the way the platform reads it.
 *
 * Windows environment variables are case-insensitive, and `process.env` honors that through a
 * proxy. `{ ...process.env }` does not, because a plain object is case-sensitive, and every
 * caller here copies the environment before handing it to a child. So on a machine that
 * spells the variable `Android_Home`, `Android_Sdk_Root` or `LocalAppData`, a direct
 * `env.ANDROID_HOME` against the copy reads as absent and the answer silently changes, while
 * the same read against `process.env` works. Nothing inside this module can tell the two
 * objects apart, so every read goes through this.
 *
 * The exact spelling is tried first, so the ordinary case costs one property read. The scan
 * after it takes the first case-insensitive match in key order, which is the answer
 * `process.env` gives for the same object.
 */
function environmentValue(env, name, platform) {
  if (!env) return undefined;
  const direct = env[name];
  if (direct !== undefined) return direct;
  if (platform !== 'win32') return undefined;
  const wanted = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === wanted) return env[key];
  }
  return undefined;
}

/**
 * Where adb lives inside one SDK root.
 *
 * Here rather than in the caller because this module owns every ADB path in the repository:
 * __tests__/scripts/adbResolutionContract.test.ts refuses a `platform-tools` segment assembled
 * anywhere else, so that the override, the PATHEXT rules, the permission checks and the device
 * guards cannot be bypassed by a path somebody rebuilt by hand. resolve-android-sdk.js asks
 * this when it needs the adb belonging to the SDK it selected, which is a different question
 * from resolveAdbPath's "where is any usable adb".
 */
function adbPathInSdkRoot(sdkRoot, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.join(sdkRoot, PLATFORM_TOOLS_DIRECTORY, executableName(platform));
}

function isUsableExecutable(candidate, platform, requireExecutable, fileSystem = fs) {
  try {
    const stat = fileSystem.statSync(candidate);
    if (!stat.isFile()) return false;
    if (requireExecutable ?? platform !== 'win32') {
      return (stat.mode & 0o111) !== 0;
    }
    return true;
  } catch (error) {
    // The Codex Windows sandbox can permit exact-path access while denying
    // metadata reads outside the workspace. Treat that EPERM boundary as a
    // deferred file-type check only when F_OK proves the exact path exists.
    // The eventual child process still reports an ordinary execution failure
    // if the protected path is not actually runnable.
    if (platform === 'win32' && error?.code === 'EPERM') {
      try {
        fileSystem.accessSync(candidate, fileSystem.constants.F_OK);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

function normalizedAbsolute(candidate, cwd, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.normalize(
    pathApi.isAbsolute(candidate) ? candidate : pathApi.resolve(cwd, candidate),
  );
}

function sdkRootFromAdbPath(adbPath, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const platformTools = pathApi.dirname(adbPath);
  if (pathApi.basename(platformTools).toLowerCase() !== PLATFORM_TOOLS_DIRECTORY) return null;
  return pathApi.dirname(platformTools);
}

function hasPathSyntax(candidate, platform) {
  return path.isAbsolute(candidate)
    || (platform === 'win32' && path.win32.isAbsolute(candidate))
    || candidate.includes('/')
    || candidate.includes('\\');
}

function pathCommandCandidates(command, env, platform) {
  const pathValue = environmentValue(env, 'PATH', platform) || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const directories = pathValue.split(delimiter).filter(Boolean);
  if (platform !== 'win32') {
    return directories.map((directory) => pathApi.join(directory, command));
  }

  const extensions = (environmentValue(env, 'PATHEXT', platform) || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .filter(Boolean)
    .map((extension) => extension.toLowerCase());
  const existingExtension = pathApi.extname(command).toLowerCase();
  const names = existingExtension
    ? [command]
    : [command, ...extensions.map((extension) => `${command}${extension}`)];
  return directories.flatMap((directory) => names.map((name) => pathApi.join(directory, name)));
}

function defaultSdkRoots(env, platform, homeDirectory) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const localAppData = environmentValue(env, 'LOCALAPPDATA', platform);
    return localAppData ? [pathApi.join(localAppData, 'Android', 'Sdk')] : [];
  }
  const home = homeDirectory || environmentValue(env, 'HOME', platform) || os.homedir();
  if (!home) return [];
  if (platform === 'darwin') return [pathApi.join(home, 'Library', 'Android', 'sdk')];
  if (platform === 'linux') return [pathApi.join(home, 'Android', 'Sdk')];
  return [];
}

function unresolvedAdbMessage(attemptedPaths = []) {
  const attempted = attemptedPaths.length > 0
    ? ` Inspected: ${attemptedPaths.join(', ')}.`
    : '';
  return [
    'Could not find a usable Android Debug Bridge executable.',
    `Set ${OVERRIDE_ENV_VAR}, set ANDROID_HOME or ANDROID_SDK_ROOT,`,
    'install Android platform-tools in the standard SDK location, or pass --path.',
    attempted,
  ].join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * @returns {{path: string, source: string, sdkRoot: string | null}}
 */
function resolveAdbPath(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const cwd = options.cwd || process.cwd();
  const requireExecutable = options.requireExecutable;
  const fileSystem = options.fileSystem || fs;
  const attemptedPaths = [];
  const attemptedKeys = new Set();

  function inspect(candidate, source, sdkRoot = null) {
    if (!candidate || !String(candidate).trim()) return null;
    const absolute = normalizedAbsolute(String(candidate).trim(), cwd, platform);
    const key = platform === 'win32' ? absolute.toLowerCase() : absolute;
    if (!attemptedKeys.has(key)) {
      attemptedKeys.add(key);
      attemptedPaths.push(absolute);
    }
    if (!isUsableExecutable(absolute, platform, requireExecutable, fileSystem)) return null;
    return {
      path: absolute,
      source,
      sdkRoot: sdkRoot
        ? normalizedAbsolute(sdkRoot, cwd, platform)
        : sdkRootFromAdbPath(absolute, platform),
    };
  }

  function inspectCommand(command, source) {
    for (const candidate of pathCommandCandidates(command, env, platform)) {
      const resolved = inspect(candidate, source);
      if (resolved) return resolved;
    }
    return null;
  }

  const requestedPath = options.requestedPath && String(options.requestedPath).trim();
  if (requestedPath) {
    const requested = hasPathSyntax(requestedPath, platform)
      ? inspect(requestedPath, 'explicit')
      : inspectCommand(requestedPath, 'explicit');
    if (requested) return requested;
    if (hasPathSyntax(requestedPath, platform)) {
      throw new Error(`Explicit ADB path is not a usable executable: ${attemptedPaths[0]}`);
    }
  }

  const overrideValue = environmentValue(env, OVERRIDE_ENV_VAR, platform);
  const overridePath = overrideValue && String(overrideValue).trim();
  if (overridePath) {
    const override = hasPathSyntax(overridePath, platform)
      ? inspect(overridePath, OVERRIDE_ENV_VAR)
      : inspectCommand(overridePath, OVERRIDE_ENV_VAR);
    if (override) return override;
    throw new Error(`${OVERRIDE_ENV_VAR} does not name a usable executable. ${unresolvedAdbMessage(attemptedPaths)}`);
  }

  for (const [source, sdkRoot] of [
    ['ANDROID_HOME', environmentValue(env, 'ANDROID_HOME', platform)],
    ['ANDROID_SDK_ROOT', environmentValue(env, 'ANDROID_SDK_ROOT', platform)],
  ]) {
    if (!sdkRoot) continue;
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const resolved = inspect(
      pathApi.join(sdkRoot, 'platform-tools', executableName(platform)),
      source,
      sdkRoot,
    );
    if (resolved) return resolved;
  }

  const configuredDefaults = options.defaultSdkRoots
    || defaultSdkRoots(env, platform, options.homeDirectory);
  for (const sdkRoot of configuredDefaults) {
    const pathApi = platform === 'win32' ? path.win32 : path.posix;
    const resolved = inspect(
      pathApi.join(sdkRoot, 'platform-tools', executableName(platform)),
      'installed',
      sdkRoot,
    );
    if (resolved) return resolved;
  }

  const fromPath = inspectCommand(executableName(platform), 'PATH');
  if (fromPath) return fromPath;

  throw new Error(unresolvedAdbMessage(attemptedPaths));
}

function parseCliArguments(argv) {
  let requestedPath = null;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--json') {
      json = true;
    } else if (argument === '--path') {
      requestedPath = argv[index + 1];
      if (!requestedPath) throw new Error('--path requires a value');
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  return { requestedPath, json };
}

module.exports = {
  OVERRIDE_ENV_VAR,
  PLATFORM_TOOLS_DIRECTORY,
  adbPathInSdkRoot,
  defaultSdkRoots,
  environmentValue,
  executableName,
  // Exported for resolve-android-sdk.js, which asks whether ONE path is a usable adb rather
  // than searching for any. The file-type, permission and Windows EPERM rules belong here.
  isUsableAdbExecutable: isUsableExecutable,
  // Exported for resolve-android-sdk.js, which spells absolute paths the same way for the
  // same reason: a root handed to a child process whose working directory is android/ has
  // to survive that change of directory, and win32 and POSIX disagree about what absolute
  // means. A second copy of that rule is how the two would drift.
  normalizedAbsolute,
  pathCommandCandidates,
  resolveAdbPath,
  sdkRootFromAdbPath,
  unresolvedAdbMessage,
};

if (require.main === module) {
  try {
    const cli = parseCliArguments(process.argv.slice(2));
    const resolved = resolveAdbPath({ requestedPath: cli.requestedPath });
    process.stdout.write(`${cli.json ? JSON.stringify(resolved) : resolved.path}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
