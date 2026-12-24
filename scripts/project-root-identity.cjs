// The one canonical form of a worktree or project-root path, and the id Metro serves for it.
//
// Why this exists. A directory link (a Windows junction, or a symlink on macOS and Linux) anywhere
// above a worktree gives it two valid spellings, and the tools in this repository disagree about
// which they report. The shell, `process.cwd()` and a script's `$PSScriptRoot` keep the spelling the
// user entered. Node's module loader (`__dirname`, `import.meta.url`), `fs.realpathSync` and
// `git rev-parse --show-toplevel` give the real one. Metro hashes the real one, because it is loaded
// through the module loader, so a launcher that hashed the entered spelling rejected its own healthy
// Metro as "serving another worktree", and a device claim written in one spelling was refused as
// "a different worktree" when another tool read it back in the other.
//
// The rule: everywhere a worktree or project-root path is hashed, compared or stored for comparison,
// it goes through this module first, so both sides of every comparison are the real path. A path that
// does not exist (a claim can name a worktree that was removed since) keeps the spelling it had, so a
// machine with no links gets exactly the values it always got and saved ids and claims keep matching.
//
// Which resolution this is: the JavaScript `fs.realpathSync`, the one Node's module loader applies to
// `__dirname`, so the id of a checkout is exactly what it was before this module existed whenever the
// loader's answer is the entered path. It resolves links (junctions and symlinks) and nothing else. It
// deliberately is NOT `fs.realpathSync.native`, which also expands 8.3 short names and `subst` and mapped
// network drives: for a checkout reached that way it would hash a different path than the loader gives
// Metro, and the id of a machine with no directory links would change.
//
// Plain CommonJS with no dependencies outside Node, because metro.config.js loads it (the EAS upload
// allowlist in .easignore names it for that reason) and the PowerShell launchers run it as a command
// line tool rather than keeping a second resolver of their own. That is the point of the command line
// form below: the PowerShell scripts and the JavaScript ones cannot disagree about a path if they ask
// the same function.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * `value` with every directory link resolved, or null when it is not an absolute path or does not
 * exist. This is the JavaScript `fs.realpathSync`, the resolution Node's module loader applies to
 * `__dirname`: it resolves links and nothing else. It does not settle letter case, 8.3 short names or
 * `subst` and mapped drives, which `fs.realpathSync.native` would, because Metro's own id does not.
 */
function resolveLinks(value) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value)) return null;
  try {
    return fs.realpathSync(value);
  } catch {
    return null;
  }
}

/** The absolute form of `value`, links resolved when the path exists. */
function canonicalProjectPath(value) {
  const absolute = path.resolve(String(value ?? ''));
  return resolveLinks(absolute) ?? absolute;
}

/**
 * The identity metro.config.js serves at /__stfuai_project_root for a project root: the SHA-256 of the
 * lowercased canonical path. For a path with no link anywhere in it this is the value the code computed
 * before this module existed (the absolute path, lowercased), which is the compatibility requirement.
 */
function projectRootId(value) {
  return crypto.createHash('sha256').update(canonicalProjectPath(value).toLowerCase()).digest('hex');
}

/**
 * Command line form, for the PowerShell launchers: `node project-root-identity.cjs <path>` prints one
 * line of JSON, `{"path":"<canonical path>","id":"<id>"}`. Non-ASCII characters are written as \uXXXX
 * escapes so the answer does not depend on the console code page that carries it back.
 */
function describeForCommandLine(value) {
  const canonical = canonicalProjectPath(value);
  return JSON.stringify({ path: canonical, id: projectRootId(canonical) })
    .replace(/[\u007f-￿]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

if (require.main === module) {
  const target = process.argv[2];
  if (!target || process.argv.length !== 3) {
    process.stderr.write('Usage: node project-root-identity.cjs <path>\n');
    process.exit(2);
  }
  process.stdout.write(`${describeForCommandLine(target)}\n`);
}

module.exports = { resolveLinks, canonicalProjectPath, projectRootId, describeForCommandLine };
