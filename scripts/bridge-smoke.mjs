import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pty from 'node-pty';
import xterm from '@xterm/headless';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return String(port);
}

export async function withTerminal(test, { managed = false } = {}) {
  const hunkBin = process.env.HUNK_BIN || '/opt/homebrew/bin/hunk';
  const extensionId = managed ? 'hunk-review-sidebar' : 'mark-as-reviewed';
  const port = await freePort();
  const root = mkdtempSync(join(tmpdir(), 'hunk sidebar '));
  const cwd = join(root, 'repo');
  const home = join(root, 'home');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: 'xterm-256color',
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_RUNTIME_DIR: join(root, 'runtime'),
    HUNK_MCP_PORT: port,
    HUNK_MCP_HOST: '127.0.0.1',
    HUNK_DISABLE_ANALYTICS: '1',
    HUNK_DISABLE_UPDATE_NOTICE: '1',
  };
  const term = new xterm.Terminal({ cols: 140, rows: 42, allowProposedApi: true });
  let daemon;
  let daemonExited;
  let terminalExited;
  let child;
  let exited = false;
  const run = (exe, args) => execFileSync(exe, args, { cwd, env, encoding: 'utf8', timeout: 10000, stdio: 'pipe' });
  const cli = (...args) => JSON.parse(run(hunkBin, [...args, '--json']));
  const screen = () => Array.from({ length: term.rows }, (_, i) =>
    term.buffer.active.getLine(i)?.translateToString(true) ?? '').join('\n');
  const sidebar = () => screen().split('\n').map(line => line.slice(0, 34)).join('\n');
  async function until(check, label) {
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      if (check()) return;
      if (exited) break;
    }
    throw new Error(label);
  }

  function start(args) {
    const extension = managed ? [] : ['--extension', resolve('mark-as-reviewed.tsx')];
    child = pty.spawn(hunkBin, [...args, ...extension], {
      cwd, env, cols: term.cols, rows: term.rows,
    });
    child.onData(data => term.write(data));
    terminalExited = new Promise(resolve => child.onExit(() => {
      exited = true;
      resolve();
    }));
    return child;
  }

  function bridge() {
    const path = join(home, '.cache/hunk/review-progress', `${child.pid}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  try {
    const config = join(env.XDG_CONFIG_HOME, 'hunk');
    for (const dir of [cwd, home, config, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR, env.XDG_CACHE_HOME]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    if (managed) {
      const installed = join(config, 'extensions', 'installed', extensionId);
      mkdirSync(installed, { recursive: true, mode: 0o700 });
      for (const path of ['package.json', 'mark-as-reviewed.tsx', 'src']) {
        cpSync(resolve(path), join(installed, path), { recursive: true });
      }
    }
    writeFileSync(join(config, 'config.toml'),
      `theme = "gruvbox-dark-hard"\n[extension.${extensionId}]\nprogressBridge = true\n`);
    daemon = spawn(hunkBin, ['daemon', 'serve'], { cwd, env, stdio: 'ignore' });
    daemonExited = new Promise(resolve => daemon.once('close', resolve));
    let status;
    await until(() => {
      if (daemon.exitCode !== null || !daemon.pid) throw new Error('test daemon exited');
      status = cli('daemon', 'status').daemon;
      return status?.pid === daemon.pid;
    }, 'test daemon PID');
    console.log(`Hunk ${status.appVersion} with ${extensionId}`);
    await test({ root, cwd, run, cli, start, bridge, term, screen, sidebar, until });
  } finally {
    if (child && !exited) {
      child.kill();
      await Promise.race([terminalExited, sleep(1000)]);
      if (!exited) child.kill('SIGKILL');
      await terminalExited;
    }
    if (daemon) {
      daemon.kill();
      await Promise.race([daemonExited, sleep(1000)]);
      if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGKILL');
      await daemonExited;
    }
    term.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}

async function startReview({ cwd, run, cli, start, bridge, until }, paths) {
  const git = (...args) => run('git', ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args]);
  git('init', '-q');
  for (const path of paths) writeFileSync(join(cwd, path), 'before\n');
  git('add', ...paths);
  git('commit', '-qm', 'fixture');
  for (const path of paths) writeFileSync(join(cwd, path), 'after\n');
  const child = start(['diff', '--sidebar', '--agent-notes']);
  await until(() => bridge()?.version === 2, 'version 2 bridge');
  let session;
  await until(() => {
    session = cli('session', 'list').sessions.find(s => s.pid === child.pid);
    return session;
  }, 'terminal session registered');
  const id = session.sessionId;
  const review = cli('session', 'review', id, '--include-patch').review;
  const patch = createHash('sha256').update(JSON.stringify(review.files.map(f => [f.path, f.patch]))).digest('hex');
  const initial = bridge();
  assert.equal(initial.patch, patch);
  assert.equal(initial.all_reviewed, false);

  const send = async key => {
    child.write(key);
    await sleep(450);
  };
  async function save(key, text, count) {
    await send(key);
    await send(text);
    await send('\x13');
    await until(() => bridge()?.notes.length === count, 'saved user note');
  }
  return { child, id, patch, initial, send, save };
}

async function checkBridge(terminal) {
  const { cli, bridge, sidebar, until } = terminal;
  const { id, patch, initial, send, save } = await startReview(terminal, ['a.txt']);
  const userNotes = () => cli('session', 'comment', 'list', id, '--type', 'user').comments;
  await save('c', '?test', 1);
  const question = userNotes()[0].noteId;
  await save('R', 'first', 2);
  const first = userNotes().find(note => note.noteId !== question);
  assert.equal(first.parentId, question);
  const agent = cli('session', 'comment', 'add', id, '--reply-to', question, '--summary', 'answer').result.commentId;
  await until(() => bridge()?.parents.some(link => link.id === agent && link.parent === question), 'agent link');
  cli('session', 'navigate', id, '--comment', agent);
  await sleep(450);
  await send('j');
  await send('j');
  await save('R', 'second', 3);
  const users = userNotes();
  const second = users.find(note => note.noteId !== question && note.noteId !== first.noteId);
  assert.equal(second.parentId, agent);
  const history = bridge().notes;
  assert.deepEqual(history.map(note => note.id), [question, first.noteId, second.noteId]);
  assert.equal(users.length, 3);
  assert.deepEqual(history.map(note => note.thread), [question, question, question]);
  assert.deepEqual(history.map(note => note.startsQuestion), [true, false, false]);
  assert.ok(bridge().parents.some(link => link.id === second.noteId && link.parent === agent));

  const revision = bridge().revision;
  await send('r');
  await until(() => bridge()?.revision > revision, 'reload');
  assert.equal(bridge().identity, initial.identity);
  assert.deepEqual(bridge().notes, history);
  assert.deepEqual(userNotes().map(note => note.noteId).sort(), history.map(note => note.id).sort());
  cli('session', 'comment', 'clear', id, '--all', '--yes');
  await until(() => !sidebar().includes('note ·') && !sidebar().includes('notes ·'), 'clear');
  assert.equal(userNotes().length, 0);
  await send('x');
  await until(() => bridge()?.all_reviewed, 'mark');
  assert.deepEqual(bridge().notes, history);
  assert.equal(bridge().patch, patch);
  await send('q');
  await until(() => !bridge(), 'quit removes the bridge');
  console.log('PASS: user saves, direct agent parent, thread roots, patch, reload, clear, mark and quit');
}

async function checkFiltering(terminal) {
  const { cwd, bridge, sidebar, until } = terminal;
  const { child, initial, send, save } = await startReview(terminal, ['a.txt', 'b.txt']);
  await save('c', '?test', 1);
  await send('x');
  await until(() => bridge()?.files[0].complete, 'mark first file');
  const history = bridge().notes;
  async function toggleHiding(hidden) {
    child.write('\x1b[<0;5;3M');
    await sleep(100);
    child.write('\x1b[<0;5;3m');
    await until(() => bridge()?.hidden === hidden && sidebar().includes('a.txt') !== hidden,
      hidden ? 'hide reviewed file' : 'show reviewed file');
    assert.equal(bridge().identity, initial.identity);
    assert.equal(bridge().patch, initial.patch);
    assert.deepEqual(bridge().notes, history);
    assert.equal(bridge().all_reviewed, false);
  }
  await toggleHiding(true);
  await toggleHiding(false);
  assert.equal(bridge().files[0].complete, true);
  await toggleHiding(true);
  writeFileSync(join(cwd, 'a.txt'), 'different\n');
  await send('r');
  await until(() => sidebar().includes('a.txt') && bridge()?.identity !== initial.identity,
    'changed hidden file becomes visible');
  assert.notEqual(bridge().patch, initial.patch);
  assert.deepEqual(bridge().notes, []);
  assert.equal(bridge().files[0].complete, false);
  assert.equal(bridge().all_reviewed, false);
  console.log('PASS: hide, show, and change a hidden file');
}

if (import.meta.main) {
  await withTerminal(checkBridge);
  await withTerminal(checkFiltering);
}
