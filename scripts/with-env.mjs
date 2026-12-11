// Runs a command with an extra env file loaded, without a dependency.
//
//     node scripts/with-env.mjs .env.demo go run ./api/cmd/api
//
// Why this exists: npm scripts have no portable way to set an environment
// variable. `FOO=bar cmd` is POSIX-only and `set FOO=bar && cmd` is cmd.exe
// only, and this repo develops on Windows and runs CI on Linux. The usual
// answer is the cross-env package, but every dependency here has to be
// justified, and this is twenty lines of Node that ships with the toolchain.
//
// Variables set here land in the CHILD PROCESS environment, which matters for
// the Go services: they call config.LoadDotEnv(".env") themselves, and a real
// environment variable wins over a .env entry. So .env.demo overrides .env
// without either file knowing about the other.

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';

const [envFile, command, ...args] = process.argv.slice(2);

if (!envFile || !command) {
  console.error('usage: node scripts/with-env.mjs <env-file> <command> [args...]');
  process.exit(2);
}

/** Parses KEY=VALUE lines, ignoring blanks and # comments. */
function parseEnvFile(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    console.error(`with-env: cannot read ${path}: ${err.message}`);
    console.error(`with-env: copy ${path}.example to ${path} first`);
    process.exit(2);
  }

  const vars = {};
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;

    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;

    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    // Strip one layer of matching quotes, so a value with spaces survives.
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

const child = spawn(command, args, {
  env: { ...process.env, ...parseEnvFile(envFile) },
  stdio: 'inherit',
  // Windows resolves `go` to `go.exe` through PATHEXT, which only the shell
  // does; without this the spawn fails with ENOENT on a command that works
  // perfectly from the same terminal.
  shell: process.platform === 'win32',
});

child.on('error', (err) => {
  console.error(`with-env: failed to start ${command}: ${err.message}`);
  process.exit(1);
});

// Propagate the child's exit so npm reports failure correctly. A signal death
// has no exit code, so map it to the conventional 128 + signal number.
child.on('exit', (code, signal) => {
  process.exit(signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 0));
});

// Forward termination instead of dying and orphaning the child.
//
// Node's default SIGINT/SIGTERM handling exits this process immediately, which
// leaves `go run` and the binary it spawned alive and still holding the port —
// the stale-artifact trap CLAUDE.md lists five instances of, except here you
// get it by pressing Ctrl+C. Registering a listener replaces that default, so
// the wrapper now waits for the child's own graceful shutdown and the `exit`
// handler above is what ends it.
//
// Note the Windows limit: `shell: true` means the child is cmd.exe, and
// TerminateProcess does not walk its descendants, so this only reliably reaches
// `go run` on POSIX. Interactive Ctrl+C still works on Windows because the
// console delivers it to the whole process group without anyone's help.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
