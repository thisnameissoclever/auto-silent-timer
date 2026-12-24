// Shared helpers for Claude Code and Codex device-ownership hooks.
import process from 'node:process';

export const SHELL_TOOL_NAMES = new Set(['Bash', 'PowerShell', 'shell_command']);

export function parseHookInput(raw) {
  if (!raw || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function commandFromInput(input) {
  return input && typeof input.command === 'string' ? input.command : '';
}

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

export function allow() {
  process.exit(0);
}

export function allowWithContext(context) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: String(context),
      },
    })}\n`,
    () => process.exit(0),
  );
}

export function deny(reason) {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: String(reason),
      },
    })}\n`,
    () => process.exit(0),
  );
}
