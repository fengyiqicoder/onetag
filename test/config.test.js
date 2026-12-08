'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../lib/cli/config');

const saved = { home: process.env.ONETAG_HOME, relay: process.env.ONETAG_RELAY };
let home;

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

test.beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'onetag-'));
  process.env.ONETAG_HOME = home;
});

test.afterEach(() => {
  restore('ONETAG_HOME', saved.home);
  restore('ONETAG_RELAY', saved.relay);
  fs.rmSync(home, { recursive: true, force: true });
});

function project() {
  return fs.mkdtempSync(path.join(home, 'proj-'));
}

test('identity round-trips and the file is mode 600', () => {
  const cwd = project();
  assert.strictEqual(config.loadIdentity(cwd), null);
  const identity = {
    id: 'sess1',
    secret: 's3cret',
    owner: 'Ann',
    title: 'proj',
    relay: 'http://127.0.0.1:1',
    readonly: true,
  };
  config.saveIdentity(cwd, identity);
  assert.deepStrictEqual(config.loadIdentity(cwd), identity);
  const file = path.join(home, 'sessions', config.projectKey(cwd) + '.json');
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.join(home, 'sessions')).mode & 0o777, 0o700);
});

test('same directory gives the same projectKey, different directory a different one', () => {
  const a = project();
  const b = project();
  const key = config.projectKey(a);
  assert.match(key, /^[0-9a-f]{16}$/);
  assert.strictEqual(config.projectKey(a), key);
  assert.strictEqual(config.projectKey(path.join(a, '.')), key);
  const link = path.join(home, 'link-to-a');
  fs.symlinkSync(a, link);
  assert.strictEqual(config.projectKey(link), key);
  assert.notStrictEqual(config.projectKey(b), key);
  assert.strictEqual(config.sessionDir(a), path.join(home, 'sessions', key) + path.sep);
});

test('ONETAG_HOME and ONETAG_RELAY override defaults', () => {
  assert.strictEqual(config.home(), home);
  delete process.env.ONETAG_HOME;
  assert.strictEqual(config.home(), path.join(os.homedir(), '.onetag'));
  delete process.env.ONETAG_RELAY;
  assert.strictEqual(config.relayUrl(), 'https://bot.onetagai.com');
  process.env.ONETAG_RELAY = 'http://127.0.0.1:9';
  assert.strictEqual(config.relayUrl(), 'http://127.0.0.1:9');
});

test('defaultTitle is the directory basename', () => {
  const cwd = path.join(project(), 'my-app');
  fs.mkdirSync(cwd);
  assert.strictEqual(config.defaultTitle(cwd), 'my-app');
  const owner = config.defaultOwner();
  assert.strictEqual(typeof owner, 'string');
  assert.ok(owner.length > 0);
});

test('saveIdentity replaces the file through a rename and leaves no temp file', () => {
  const cwd = project();
  config.saveIdentity(cwd, { id: 'a', secret: 's' });
  const file = path.join(home, 'sessions', config.projectKey(cwd) + '.json');
  fs.chmodSync(file, 0o644);
  const before = fs.statSync(file).ino;
  config.saveIdentity(cwd, { id: 'b', secret: 's' });
  assert.notStrictEqual(fs.statSync(file).ino, before);
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepStrictEqual(config.loadIdentity(cwd), { id: 'b', secret: 's' });
  assert.deepStrictEqual(fs.readdirSync(path.join(home, 'sessions')).filter((f) => f.endsWith('.tmp')), []);
});

test('a subdirectory of a connected project resolves to the project root', () => {
  const root = project();
  const sub = path.join(root, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  assert.strictEqual(config.projectRoot(sub), sub);
  assert.strictEqual(config.loadIdentity(sub), null);
  config.saveIdentity(root, { id: 'r', secret: 's' });
  assert.strictEqual(config.projectRoot(sub), fs.realpathSync(root));
  assert.strictEqual(config.projectRoot(root), fs.realpathSync(root));
  assert.deepStrictEqual(config.loadIdentity(sub), { id: 'r', secret: 's' });
  assert.strictEqual(config.sessionDir(sub), config.sessionDir(root));
  // Saving from the subdirectory updates the project's identity.
  config.saveIdentity(sub, { id: 'r2', secret: 's' });
  assert.deepStrictEqual(config.loadIdentity(root), { id: 'r2', secret: 's' });
  assert.ok(!fs.existsSync(path.join(home, 'sessions', config.projectKey(sub) + '.json')));
});

test('the walk up never adopts an identity saved for the home directory or the filesystem root', (t) => {
  const prevHome = process.env.HOME;
  const fakeHome = fs.realpathSync(project());
  process.env.HOME = fakeHome;
  t.after(() => restore('HOME', prevHome));
  const sub = path.join(fakeHome, 'code', 'app');
  fs.mkdirSync(sub, { recursive: true });
  config.saveIdentity(fakeHome, { id: 'home', secret: 's' });
  config.saveIdentity('/', { id: 'root', secret: 's' });
  assert.strictEqual(config.projectRoot(sub), sub);
  assert.strictEqual(config.loadIdentity(sub), null);
  assert.notStrictEqual(config.sessionDir(sub), config.sessionDir(fakeHome));
  // The home directory and / themselves still use their own identity.
  assert.deepStrictEqual(config.loadIdentity(fakeHome), { id: 'home', secret: 's' });
  assert.deepStrictEqual(config.loadIdentity('/'), { id: 'root', secret: 's' });
  // A project below home still covers its own subdirectories.
  config.saveIdentity(path.join(fakeHome, 'code'), { id: 'code', secret: 's' });
  assert.deepStrictEqual(config.loadIdentity(sub), { id: 'code', secret: 's' });
});
