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
  env: new Set(['-u', '-C', '--unset', '--chdir']),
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
      if (isPowerShell && ch === '`' && next !== undefined) {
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
          else if (isPowerShell && innerCh === '`' && innerNext !== undefined) j += 1;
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
      } else if (isPowerShell && ch === '`' && next !== undefined) {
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

/** Strips outer matching subshell parentheses `( ... )` from a statement while ignoring quoted parens. */
function unwrapSubshell(statement, { isPowerShell = false } = {}) {
  let text = statement.trim();
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let quote = null;
    let wrapsWhole = true;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      const next = text[i + 1];
      if (quote === "'") {
        if (ch === "'" && isPowerShell && next === "'") i += 1;
        else if (ch === "'") quote = null;
        continue;
      }
      if (quote === '"') {
        if (!isPowerShell && ch === '\\' && next !== undefined) i += 1;
        else if (isPowerShell && ch === '`' && next !== undefined) i += 1;
        else if (ch === '"') quote = null;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (!isPowerShell && ch === '\\' && next !== undefined) {
        i += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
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
      } else if (isPowerShell && ch === '`' && next !== undefined) {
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

function stripLeadingNoise(tokens, extraCommands = []) {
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
      if (base === 'env') {
        const shortSplit = /^-[i0v]*S([\s\S]*)$/.exec(arg);
        if (shortSplit) {
          if (shortSplit[1]) {
            extraCommands.push(`env ${[shortSplit[1], ...tokens.slice(index + 1).map(quoteIfNeeded)].join(' ')}`);
            return [];
          }
          if (tokens[index + 1] !== undefined) {
            extraCommands.push(`env ${[tokens[index + 1], ...tokens.slice(index + 2).map(quoteIfNeeded)].join(' ')}`);
            return [];
          }
        }
        if (arg === '--split-string' && tokens[index + 1] !== undefined) {
          extraCommands.push(`env ${[tokens[index + 1], ...tokens.slice(index + 2).map(quoteIfNeeded)].join(' ')}`);
          return [];
        }
        if (arg.startsWith('--split-string=')) {
          extraCommands.push(`env ${[arg.slice('--split-string='.length), ...tokens.slice(index + 1).map(quoteIfNeeded)].join(' ')}`);
          return [];
        }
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

function quoteStartProcessArg(part) {
  const text = String(part);
  if (!/[;|&<>\r\n]/.test(text)) return text;
  if (text.includes('"')) return `'${text.replaceAll("'", "''")}'`;
  return `"${text}"`;
}

function tokenizeStartProcess(statement) {
  const items = [];
  let current = '';
  let quote = null;
  let hasToken = false;
  let arrayDepth = 0;

  const flushWord = () => {
    if (hasToken) {
      items.push({ kind: 'word', value: current });
      current = '';
      hasToken = false;
    }
  };

  for (let i = 0; i < statement.length; i += 1) {
    const ch = statement[i];
    const next = statement[i + 1];

    if (quote === "'") {
      if (ch === "'" && next === "'") {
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
      if (ch === '`' && next !== undefined) {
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

    if (ch === ',') {
      flushWord();
      items.push({ kind: 'comma', value: ',' });
      continue;
    }

    if (ch === '@' && next === '(') {
      flushWord();
      items.push({ kind: 'array-open', value: '@(' });
      arrayDepth += 1;
      i += 1;
      continue;
    }

    if (ch === '(' && !hasToken) {
      items.push({ kind: 'array-open', value: '(' });
      arrayDepth += 1;
      continue;
    }

    if (ch === ')' && arrayDepth > 0) {
      flushWord();
      items.push({ kind: 'array-close', value: ')' });
      arrayDepth -= 1;
      continue;
    }

    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }

    current += ch;
    hasToken = true;
  }

  flushWord();
  return items;
}

function parseStartProcessInvocation(statement) {
  const startProcessFlags = new Set(['-wait', '-nonewwindow', '-passthru', '-usenewenvironment', '-loaduserprofile']);
  const startProcessValueFlags = new Set([
    '-workingdirectory', '-windowstyle', '-verb', '-credential',
    '-redirectstandardoutput', '-redirectstandarderror', '-redirectstandardinput', '-environment',
  ]);
  const items = tokenizeStartProcess(statement);
  let startIndex = 0;
  while (startIndex < items.length) {
    if (items[startIndex].kind === 'word') {
      const base = normalizeBasename(items[startIndex].value);
      if (base === 'start-process' || base === 'saps') break;
    }
    startIndex += 1;
  }
  if (startIndex >= items.length) return null;

  let filePath = '';
  const argParts = [];
  for (let i = startIndex + 1; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind !== 'word') continue;
    const flag = item.value.toLowerCase();
    if (flag === '-filepath' && items[i + 1]?.kind === 'word') {
      filePath = items[i + 1].value;
      i += 1;
    } else if (flag === '-argumentlist') {
      i += 1;
      if (items[i]?.kind === 'array-open') {
        let depth = 1;
        i += 1;
        while (i < items.length && depth > 0) {
          if (items[i].kind === 'array-open') depth += 1;
          else if (items[i].kind === 'array-close') depth -= 1;
          else if (items[i].kind === 'word') argParts.push(items[i].value);
          i += 1;
        }
        i -= 1;
      } else if (items[i]?.kind === 'word') {
        argParts.push(items[i].value);
        while (items[i + 1]?.kind === 'comma' && items[i + 2]?.kind === 'word') {
          argParts.push(items[i + 2].value);
          i += 2;
        }
      }
    } else if (startProcessFlags.has(flag)) {
      continue;
    } else if (startProcessValueFlags.has(flag)) {
      i += 1;
    } else if (!filePath && !item.value.startsWith('-')) {
      filePath = item.value;
    } else if (filePath) {
      argParts.push(item.value);
    }
  }
  if (!filePath) return '';
  const formattedArgs = argParts.length === 1
    ? argParts[0]
    : argParts.map(quoteStartProcessArg).join(' ');
  return formattedArgs ? `${quoteIfNeeded(filePath)} ${formattedArgs}` : quoteIfNeeded(filePath);
}

function extractAttachedShellCommand(statement, shellBase) {
  let i = 0;
  let quote = null;
  let sawShell = false;

  while (i < statement.length) {
    const ch = statement[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && statement[i + 1] !== undefined) i += 2;
      else {
        if (ch === quote) quote = null;
        i += 1;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (!sawShell) {
      let end = i;
      while (end < statement.length && !/\s/.test(statement[end])) {
        if (statement[end] === "'" || statement[end] === '"') {
          const innerQ = statement[end];
          end += 1;
          while (end < statement.length && statement[end] !== innerQ) {
            if (innerQ === '"' && statement[end] === '\\' && statement[end + 1] !== undefined) end += 2;
            else end += 1;
          }
          if (end < statement.length) end += 1;
        } else {
          end += 1;
        }
      }
      const rawTok = statement.slice(i, end).replace(/^['"]|['"]$/g, '');
      if (normalizeBasename(rawTok) === shellBase) sawShell = true;
      i = end;
      continue;
    }

    if (ch !== '-' && ch !== '+') return null;
    let flagEnd = i;
    while (flagEnd < statement.length && /[A-Za-z+-]/.test(statement[flagEnd])) flagEnd += 1;
    const flag = statement.slice(i, flagEnd);
    if (flag === '--') return null;
    const nextChar = statement[flagEnd];
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(flag) && (nextChar === '"' || nextChar === "'")) {
      const q = nextChar;
      let j = flagEnd + 1;
      let body = '';
      while (j < statement.length && statement[j] !== q) {
        if (q === '"' && statement[j] === '\\' && statement[j + 1] !== undefined) {
          body += statement[j + 1];
          j += 2;
        } else {
          body += statement[j];
          j += 1;
        }
      }
      return body;
    }
    i = flagEnd;
    while (i < statement.length && !/\s/.test(statement[i])) {
      if (statement[i] === "'" || statement[i] === '"') {
        quote = statement[i];
        i += 1;
        break;
      }
      i += 1;
    }
    if ((/^-[A-Za-z]*[oO]$/.test(flag) || flag === '+o' || flag === '+O') && !quote) {
      while (i < statement.length && /\s/.test(statement[i])) i += 1;
      while (i < statement.length && !/\s/.test(statement[i])) {
        if (statement[i] === "'" || statement[i] === '"') {
          quote = statement[i];
          i += 1;
          break;
        }
        i += 1;
      }
    }
  }
  return null;
}

function classifyNestedShell(base, args, statement, found, depth) {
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
    const attached = extractAttachedShellCommand(statement, base);
    if (attached) {
      classifyInto(attached, found, false, depth + 1);
      return true;
    }
    return false;
  }
  if (base === 'start-process' || base === 'saps') {
    const rebuilt = parseStartProcessInvocation(statement);
    if (rebuilt) classifyInto(rebuilt, found, true, depth + 1);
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
    const statement = unwrapSubshell(rawStatement, { isPowerShell });
    if (statement !== rawStatement.trim()) {
      classifyInto(statement, found, isPowerShell, depth + 1);
      continue;
    }

    const rawTokens = tokenize(statement, { isPowerShell });
    const extraCommands = [];
    const tokens = stripLeadingNoise(rawTokens, extraCommands);
    for (const extra of extraCommands) {
      classifyInto(extra, found, false, depth + 1);
    }
    if (!tokens.length) continue;

    const executable = tokens[0];
    const base = normalizeBasename(executable);
    const args = tokens.slice(1);

    if (classifyNestedShell(base, args, statement, found, depth)) continue;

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
