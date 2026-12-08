'use strict';

const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_RELAY = 'https://bot.onetagai.com';

function home() {
  return process.env.ONETAG_HOME || path.join(os.homedir(), '.onetag');
}

function relayUrl() {
  return process.env.ONETAG_RELAY || DEFAULT_RELAY;
}

function projectKey(cwd) {
  const real = fs.realpathSync(cwd);
  return crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
}

function sessionsRoot() {
  return path.join(home(), 'sessions');
}

const identityFileAt = (dir) => path.join(sessionsRoot(), projectKey(dir) + '.json');

function realHome() {
  try {
    return fs.realpathSync(os.homedir());
  } catch {
    return null;
  }
}

// The project a directory belongs to: the nearest ancestor (or the directory
// itself) that has a saved identity, so an agent whose shell has moved into a
// subdirectory keeps using the same session. Without one it is `cwd` itself.
// The walk stops before the home directory and the filesystem root: an
// identity saved there applies only when `cwd` is that directory itself.
function projectRoot(cwd) {
  let dir = fs.realpathSync(cwd);
  const stops = new Set([realHome(), path.parse(dir).root]);
  for (;;) {
    if (fs.existsSync(identityFileAt(dir))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir || stops.has(parent)) return cwd;
    dir = parent;
  }
}

function identityFile(cwd) {
  return identityFileAt(projectRoot(cwd));
}

function sessionDir(cwd) {
  return path.join(sessionsRoot(), projectKey(projectRoot(cwd))) + path.sep;
}

function loadIdentity(cwd) {
  let raw;
  try {
    raw = fs.readFileSync(identityFile(cwd), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

function saveIdentity(cwd, identity) {
  const file = identityFile(cwd);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Written to a temp file and renamed, so a reader never sees half a file.
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(identity, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function defaultOwner() {
  try {
    const name = childProcess
      .execFileSync('git', ['config', 'user.name'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      })
      .trim();
    if (name) return name;
  } catch {
    // fall through to the OS username
  }
  return os.userInfo().username;
}

function defaultTitle(cwd) {
  return path.basename(path.resolve(cwd));
}

module.exports = {
  home,
  relayUrl,
  projectKey,
  projectRoot,
  loadIdentity,
  saveIdentity,
  sessionDir,
  defaultOwner,
  defaultTitle,
};
