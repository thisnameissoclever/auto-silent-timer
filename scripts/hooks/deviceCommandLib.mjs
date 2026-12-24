/**
 * Pure classification of shell commands for shared Android emulator and physical
 * device ownership in Auto Silent Timer.
 *
 * Zero sockets, zero child processes, and zero filesystem reads: safe to run on
 * every PreToolUse invocation before touching any lock file or probe port.
 */
import path from 'node:path';
import process from 'node:process';
import deviceOwner from '../dev-device-owner.js';

const { EMULATOR, PHYSICAL } = deviceOwner.RESOURCES;
const BOTH_ANDROID = [EMULATOR, PHYSICAL];

const ADB_READ_ONLY_SUBCOMMANDS = new Set([
  'devices',
  'version',
  'get-state',
  'get-serialno',
  'get-devpath',
  'help',
  'start-server',
  'wait-for-device',
]);

const ADB_GLOBAL_OPTIONS_WITH_VALUES = new Set([
  '-s',
  '-p',
  '-P',
  '-H',
  '-L',
  '-t',
  '--one-device',
]);

const EMULATOR_READ_ONLY_FLAGS = new Set([
  '-list-avds',
  '-help',
  '-h',
  '-version',
  '-accel-check',
]);

const WRAPPER_VALUE_OPTIONS = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U']),
  doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir', '--split-string']),
  timeout: new Set(['-k', '-s', '--kill-after', '--signal']),
  stdbuf: new Set(['-i', '-o', '-e', '--input', '--output', '--error']),
};

const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--max-old-space-size',
  '--conditions',
  '-C',
  '--input-type',
  '--title',
  '--inspect',
  '--inspect-brk',
]);

const NPM_VALUE_FLAGS = new Set([
  '--prefix',
  '-C',
  '--workspace',
  '-w',
  '--userconfig',
  '--cache',
  '--loglevel',
  '--registry',
]);

const DEVICE_GRADLE_TASK = /install|connected[a-z0-9]*androidtest|connectedcheck/i;
const SCRIPT_RUNNERS = new Set(['node', 'npx', 'bunx']);
const WRAPPER_COMMANDS = new Set(['sudo', 'doas', 'timeout', 'stdbuf', 'env', 'command']);
const MAX_DEPTH = 6;

function normalizeBasename(token) {
  const cleaned = String(token || '').trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return '';
  const base = path.win32.basename(cleaned.replace(/\//g, '\\')).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

function normalizePathToken(token) {
  return String(token || '').replace(/\\/g, '/').toLowerCase();
}

function usesPowerShellQuoting(toolName) {
  if (toolName === 'PowerShell') return true;
  return toolName === 'shell_command' && process.platform === 'win32';
}

/**
 * Extracts nested command strings inside `$(...)`, backticks (POSIX), and
 * leading subshell `(...)` groups so commands embedded inside substitutions
 * still get classified.
 */
function extractEmbeddedCommands(command, { isPowerShell = false } = {}) {
  const embedded = [];
  let quote = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'" && isPowerShell && next === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      if (!isPowerShell && ch === '\\' && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
        continue;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    // Read $(...) both unquoted and inside double quotes.
    if (ch === '$' && next === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQuote = null;
      while (j < command.length && depth > 0) {
        const innerCh = command[j];
        const innerNext = command[j + 1];
        if (innerQuote === "'") {
          if (innerCh === "'" && isPowerShell && innerNext === "'") j += 1;
          else if (innerCh === "'") innerQuote = null;
        } else if (innerQuote === '"') {
          if (!isPowerShell && innerCh === '\\' && innerNext !== undefined) j += 1;
          else if (innerCh === '"') innerQuote = null;
        } else if (innerCh === "'" || innerCh === '"') {
          innerQuote = innerCh;
        } else if (innerCh === '(') {
          depth += 1;
        } else if (innerCh === ')') {
          depth -= 1;
        }
        j += 1;
      }
      if (depth === 0) {
        const body = command.slice(i + 2, j - 1).trim();
        if (body) embedded.push(body);
        i = j - 1;
      }
      continue;
    }

    // Read POSIX backtick command substitutions (PowerShell uses backtick as escape).
    if (!isPowerShell && ch === '`') {
      let j = i + 1;
      while (j < command.length) {
        if (command[j] === '\\' && command[j + 1] !== undefined) {
          j += 2;
          continue;
        }
        if (command[j] === '`') break;
        j += 1;
      }
      if (j < command.length && command[j] === '`') {
        const body = command.slice(i + 1, j).trim();
        if (body) embedded.push(body);
        i = j;
      }
    }
  }

  return embedded;
}

/**
 * Splits a command string into top-level segments on `;`, `&&`, `||`, `|`, and
 * newlines while respecting single and double quotes.
 */
function splitStatements(command, { isPowerShell = false } = {}) {
  const statements = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "'") {
      current += ch;
      if (ch === "'" && isPowerShell && next === "'") {
        current += next;
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
      continue;
    }

    if (quote === '"') {
      current += ch;
      if (!isPowerShell && ch === '\\' && next !== undefined) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === '\r' || ch === '\n' || ch === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }

    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (current.trim()) statements.push(current.trim());
      current = '';
      i += 1;
      continue;
    }

    if (ch === '|') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}

/** Strips outer matching subshell parentheses `( ... )` from a statement. */
function unwrapSubshell(statement) {
  let text = statement.trim();
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') depth -= 1;
      if (depth === 0 && i < text.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

/** Tokenizes a single statement while removing surrounding quotes. */
function tokenize(statement, { isPowerShell = false } = {}) {
  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    const next = statement[i + 1];

    if (quote === "'") {
      if (ch === "'" && isPowerShell && next === "'") {
        current += "'";
        i += 1;
      } else if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (!isPowerShell && ch === '\\' && (next === '"' || next === '\\' || next === '$' || next === '`')) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    if (!isPowerShell && ch === '\\' && next !== undefined) {
      current += next;
      hasToken = true;
      i += 1;
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) tokens.push(current);
  return tokens;
}

function stripLeadingNoise(tokens) {
  let index = 0;
  while (index < tokens.length) {
    const tok = tokens[index];
    if (tok === '&' || tok === '.') {
      index += 1;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      index += 1;
      continue;
    }
    const base = normalizeBasename(tok);
    if (!WRAPPER_COMMANDS.has(base)) break;
    if (base === 'command') {
      const next = tokens[index + 1];
      if (next === '-v' || next === '-V') return [];
      index += 1;
      continue;
    }
    const valueFlags = WRAPPER_VALUE_OPTIONS[base] || new Set();
    index += 1;
    while (index < tokens.length) {
      const arg = tokens[index];
      if (arg === '--') {
        index += 1;
        break;
      }
      if (arg.startsWith('-')) {
        const hasInlineValue = arg.includes('=');
        index += (!hasInlineValue && valueFlags.has(arg)) ? 2 : 1;
        continue;
      }
      if (base === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        index += 1;
        continue;
      }
      break;
    }
    if (base === 'timeout' && index < tokens.length) {
      index += 1; // duration argument
    }
  }
  return tokens.slice(index);
}

function adbSelectorResources(args) {
  for (let i = 0; i < args.length; i += 1) {
    const value = String(args[i] || '');
    if (value === '-s') {
      const serial = String(args[i + 1] || '');
      if (/^emulator-\d+$/i.test(serial)) return [EMULATOR];
      if (/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(serial)) return [EMULATOR];
      return [PHYSICAL];
    }
    if (value === '-e') return [EMULATOR];
    if (value === '-d') return [PHYSICAL];
    if (value === '-P') {
      if (Number.parseInt(String(args[i + 1] || ''), 10) === 5038) return [EMULATOR];
      i += 1;
      continue;
    }
    if (ADB_GLOBAL_OPTIONS_WITH_VALUES.has(value)) {
      i += 1;
      continue;
    }
    if (value.startsWith('-')) continue;
    break;
  }
  return BOTH_ANDROID;
}

function adbSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const value = String(args[i] || '');
    if (ADB_GLOBAL_OPTIONS_WITH_VALUES.has(value)) {
      i += 1;
      continue;
    }
    if (value.startsWith('-')) continue;
    if (/^wait-for-/i.test(value) && args.slice(i + 1).some((rest) => !String(rest).startsWith('-'))) {
      continue;
    }
    return value.toLowerCase();
  }
  return '';
}

function recordFinding(found, resources, reason, starts = []) {
  for (const r of resources) found.resources.add(r);
  for (const s of starts) found.starts.add(s);
  if (resources.length && reason) found.reasons.add(reason);
}

function classifyAdb(args, found) {
  const sub = adbSubcommand(args);
  if (!sub || ADB_READ_ONLY_SUBCOMMANDS.has(sub)) return;
  const targets = adbSelectorResources(args);
  recordFinding(found, targets, `adb ${sub}`);
}

function classifyEmulator(args, found) {
  if (!args.length) return;
  if (args.every((arg) => EMULATOR_READ_ONLY_FLAGS.has(arg.toLowerCase()))) return;
  recordFinding(found, [EMULATOR], 'emulator launch', [EMULATOR]);
}

function classifyAvdManager(args, found) {
  const sub = args.find((arg) => !arg.startsWith('-'))?.toLowerCase() || '';
  if (sub === 'create' || sub === 'delete' || sub === 'move') {
    recordFinding(found, [EMULATOR], `avdmanager ${sub}`);
  }
}

function classifyGradle(args, found, label) {
  const deviceTask = args.find((arg) => !arg.startsWith('-') && DEVICE_GRADLE_TASK.test(arg));
  if (deviceTask) {
    recordFinding(found, BOTH_ANDROID, `${label} ${deviceTask}`);
  }
}

function classifyAgentDevice(args, found) {
  const sub = args.find((arg) => !arg.startsWith('-'))?.toLowerCase() || '';
  if (!sub || sub === 'help' || args.includes('--help') || args.includes('-h')) return;
  if (sub === 'open') {
    recordFinding(found, [EMULATOR], 'agent-device open', [EMULATOR]);
    return;
  }
  recordFinding(found, [EMULATOR], `agent-device ${sub}`);
}

function extractNpmScriptAndArgs(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const hasInline = args[i].includes('=');
    i += (!hasInline && NPM_VALUE_FLAGS.has(args[i])) ? 2 : 1;
  }
  if (args[i] === 'run' || args[i] === 'run-script') i += 1;
  while (i < args.length && args[i].startsWith('-')) {
    const hasInline = args[i].includes('=');
    i += (!hasInline && NPM_VALUE_FLAGS.has(args[i])) ? 2 : 1;
  }
  const script = String(args[i] || '').toLowerCase();
  const tail = args.slice(i + 1).filter((tok, idx) => !(idx === 0 && tok === '--'));
  return { script, tail };
}

function classifyNpm(args, found) {
  const { script, tail } = extractNpmScriptAndArgs(args);
  if (!script) return;
  if (script === 'install-apk') {
    recordFinding(found, BOTH_ANDROID, 'npm run install-apk');
    return;
  }
  if (script === 'logcat') {
    recordFinding(found, adbSelectorResources(tail), 'npm run logcat');
    return;
  }
  if (script === 'uninstall-apk') {
    recordFinding(found, adbSelectorResources(tail), 'npm run uninstall-apk');
  }
}

function firstRunnerScriptIndex(base, args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    if (args[i] === '--') return i + 1 < args.length ? i + 1 : -1;
    const hasInline = args[i].includes('=');
    if (base === 'node' && !hasInline && NODE_VALUE_FLAGS.has(args[i])) {
      i += 2;
    } else {
      i += 1;
    }
  }
  return i < args.length ? i : -1;
}

function quoteIfNeeded(token) {
  const text = String(token);
  return /\s/.test(text) ? `"${text}"` : text;
}

function classifyNestedShell(base, args, found, depth) {
  if (depth >= MAX_DEPTH) return false;
  if (base === 'powershell' || base === 'pwsh') {
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i].toLowerCase();
      if ((flag === '-command' || flag === '-c') && args[i + 1]) {
        const nested = args.slice(i + 1).join(' ');
        classifyInto(nested, found, true, depth + 1);
        return true;
      }
      if (flag === '-file' && args[i + 1]) return true;
    }
    return false;
  }
  if (base === 'cmd') {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i].toLowerCase();
      if ((lower === '/c' || lower === '/k') && args[i + 1]) {
        classifyInto(args.slice(i + 1).join(' '), found, false, depth + 1);
        return true;
      }
      if ((lower.startsWith('/c') || lower.startsWith('/k')) && args[i].length > 2) {
        const attached = args[i].slice(2);
        const nested = [attached, ...args.slice(i + 1)].join(' ');
        classifyInto(nested, found, false, depth + 1);
        return true;
      }
    }
    return false;
  }
  if (base === 'bash' || base === 'sh' || base === 'zsh' || base === 'dash' || base === 'ksh') {
    for (let i = 0; i < args.length; i += 1) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(args[i]) && args[i + 1]) {
        classifyInto(args[i + 1], found, false, depth + 1);
        return true;
      }
    }
    return false;
  }
  if (base === 'start-process' || base === 'saps') {
    const startProcessFlags = new Set(['-wait', '-nonewwindow', '-passthru', '-usenewenvironment', '-loaduserprofile']);
    const startProcessValueFlags = new Set([
      '-workingdirectory', '-windowstyle', '-verb', '-credential',
      '-redirectstandardoutput', '-redirectstandarderror', '-redirectstandardinput', '-environment',
    ]);
    let filePath = '';
    const argParts = [];
    for (let i = 0; i < args.length; i += 1) {
      const flag = args[i].toLowerCase();
      if (flag === '-filepath' && args[i + 1]) {
        filePath = args[i + 1];
        i += 1;
      } else if (flag === '-argumentlist') {
        i += 1;
        while (i < args.length) {
          const raw = args[i];
          const lower = raw.toLowerCase();
          if (argParts.length > 0 && !args[i - 1]?.endsWith(',') && (startProcessFlags.has(lower) || startProcessValueFlags.has(lower))) {
            break;
          }
          argParts.push(raw.replace(/,$/, ''));
          i += 1;
          if (!raw.endsWith(',') && args[i] && (startProcessFlags.has(args[i].toLowerCase()) || startProcessValueFlags.has(args[i].toLowerCase()))) {
            break;
          }
        }
        i -= 1;
      } else if (startProcessFlags.has(flag)) {
        continue;
      } else if (startProcessValueFlags.has(flag)) {
        i += 1;
      } else if (!filePath && !args[i].startsWith('-')) {
        filePath = args[i];
      } else if (filePath) {
        argParts.push(args[i]);
      }
    }
    if (filePath) {
      const rebuilt = [quoteIfNeeded(filePath), ...argParts.map((part) => quoteIfNeeded(part.replace(/,$/, '')))].join(' ');
      classifyInto(rebuilt, found, true, depth + 1);
    }
    return true;
  }
  return false;
}

function classifyInto(command, found, isPowerShell, depth) {
  if (depth >= MAX_DEPTH) return;

  for (const embedded of extractEmbeddedCommands(command, { isPowerShell })) {
    classifyInto(embedded, found, isPowerShell, depth + 1);
  }

  for (const rawStatement of splitStatements(command, { isPowerShell })) {
    const statement = unwrapSubshell(rawStatement);
    if (statement !== rawStatement.trim()) {
      classifyInto(statement, found, isPowerShell, depth + 1);
      continue;
    }

    const rawTokens = tokenize(statement, { isPowerShell });
    const tokens = stripLeadingNoise(rawTokens);
    if (!tokens.length) continue;

    const executable = tokens[0];
    const base = normalizeBasename(executable);
    const args = tokens.slice(1);

    if (classifyNestedShell(base, args, found, depth)) continue;

    if (base === 'adb') {
      classifyAdb(args, found);
      continue;
    }
    if (base === 'emulator') {
      classifyEmulator(args, found);
      continue;
    }
    if (base === 'avdmanager') {
      classifyAvdManager(args, found);
      continue;
    }
    if (base === 'gradlew' || base === 'gradle') {
      classifyGradle(args, found, base);
      continue;
    }
    if (base === 'agent-device') {
      classifyAgentDevice(args, found);
      continue;
    }
    if (base === 'npm') {
      classifyNpm(args, found);
      continue;
    }
    if (SCRIPT_RUNNERS.has(base) && args.length) {
      const scriptIdx = firstRunnerScriptIndex(base, args);
      if (scriptIdx >= 0) {
        const scriptPath = normalizePathToken(args[scriptIdx]);
        const scriptArgs = args.slice(scriptIdx + 1);
        if (scriptPath.endsWith('scripts/run-adb.js') || scriptPath === 'run-adb.js') {
          classifyAdb(scriptArgs, found);
        } else if (scriptPath.endsWith('scripts/run-gradle.js') || scriptPath === 'run-gradle.js') {
          classifyGradle(scriptArgs, found, 'run-gradle.js');
        }
      }
    }
  }
}

export function classifyDeviceCommand(command, { toolName = '' } = {}) {
  const text = String(command || '');
  const found = {
    resources: new Set(),
    reasons: new Set(),
    starts: new Set(),
  };
  if (!text.trim()) return { resources: [], reasons: [], starts: [] };

  const isPowerShell = usesPowerShellQuoting(toolName);
  classifyInto(text, found, isPowerShell, 0);

  return {
    resources: [...found.resources],
    reasons: [...found.reasons],
    starts: [...found.starts],
  };
}
