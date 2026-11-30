import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import pty from 'node-pty';
import xterm from '@xterm/headless';

const hunkBin = process.env.HUNK_BIN || '/opt/homebrew/bin/hunk';
const root = mkdtempSync(join(tmpdir(), 'hunk-sidebar-hunkless-'));
const cwd = join(root, 'repo');
const home = join(root, 'home');
mkdirSync(cwd);
mkdirSync(home);
// HOME isolates the progress bridge output in ~/.cache/hunk/review-progress.
const env = { ...process.env, TERM: 'xterm-256color', HOME: home, XDG_CONFIG_HOME: join(root, 'config') };
mkdirSync(join(env.XDG_CONFIG_HOME, 'hunk'), { recursive: true });
writeFileSync(join(env.XDG_CONFIG_HOME, 'hunk/config.toml'),
  'theme = "gruvbox-dark-hard"\n[extension.mark-as-reviewed]\nprogressBridge = true\n');
const run = (exe, args) => execFileSync(exe, args, { cwd, env, encoding: 'utf8' });
const git = (...args) => run('git', ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args]);
git('init', '-q');
mkdirSync(join(cwd, 'a'));
writeFileSync(join(cwd, 'aaa.txt'), 'before\n');
writeFileSync(join(cwd, 'a/pure.txt'), 'unchanged content\n');
writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0, 1, 2, 0]));
writeFileSync(join(cwd, 'script.sh'), 'echo hi\n');
git('add', '.');
git('commit', '-qm', 'fixture');
// One text hunk, one pure move, and three changes without any text hunk.
// No deleted empty file here: Git pairs it with the new empty file as a pure rename.
writeFileSync(join(cwd, 'aaa.txt'), 'after\n');
mkdirSync(join(cwd, 'b'));
git('mv', 'a/pure.txt', 'b/pure.txt');
writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0, 3, 4, 0]));
writeFileSync(join(cwd, 'empty.txt'), '');
chmodSync(join(cwd, 'script.sh'), 0o755);
git('add', '-A');

const term = new xterm.Terminal({ cols: 140, rows: 42, allowProposedApi: true });
let output = '';
let child;
let exited = false;
const screen = () => Array.from({ length: term.rows }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true) ?? '').join('\n');
const sidebar = () => screen().split('\n').map(line => line.slice(0, 34)).join('\n');
const bridge = () => {
  const directory = join(home, '.cache/hunk/review-progress');
  const name = existsSync(directory) && readdirSync(directory).find(entry => entry.endsWith('.json'));
  return name ? JSON.parse(readFileSync(join(directory, name), 'utf8')) : null;
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, label) {
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (test()) return;
    if (exited) break;
  }
  throw new Error(`${label}\n${screen()}\n${JSON.stringify(bridge())}\n${output.slice(-2000)}`);
}
const progress = count => until(() => sidebar().includes(`${count}/5 reviewed`), `${count}/5 reviewed`);
try {
  child = pty.spawn(hunkBin, ['diff', 'HEAD', '--sidebar', '--extension', resolve('mark-as-reviewed.tsx')], { cwd, env, cols: 140, rows: 42 });
  child.onData(data => { output += data; term.write(data); });
  child.onExit(() => { exited = true; });
  await until(() => sidebar().includes('1/5 reviewed') && sidebar().includes('▣ R pure.txt'), 'pure move starts reviewed');
  await until(() => bridge()?.all_reviewed === false, 'bridge reports pending changes');
  child.write('x');
  await progress(2);
  // Each `>` must land on the next hunk-less file, and `x` must mark it.
  for (const count of [3, 4, 5]) {
    child.write('>');
    await sleep(300);
    child.write('x');
    await progress(count);
  }
  for (const name of ['blob.bin', 'empty.txt', 'script.sh']) {
    assert.match(sidebar(), new RegExp(`▣ [MAD] ${name.replace('.', '\\.')}`), `${name} shows as complete`);
  }
  await until(() => bridge()?.all_reviewed === true, 'bridge reports all_reviewed after every change is marked');
  // `X` on the selected hunk-less file still toggles it.
  child.write('X');
  await progress(4);
  await until(() => bridge()?.all_reviewed === false, 'bridge drops all_reviewed after unmarking');
  // Move to the text file, then `<` must walk back to the unmarked hunk-less file.
  const textRow = screen().split('\n').findIndex(line => line.slice(0, 34).includes('aaa.txt'));
  child.write(`\x1b[<0;10;${textRow + 1}M`);
  await sleep(100);
  child.write(`\x1b[<0;10;${textRow + 1}m`);
  await sleep(300);
  child.write('<');
  await sleep(300);
  child.write('x');
  await progress(5);
  await until(() => bridge()?.all_reviewed === true, 'bridge reports all_reviewed again');
  console.log('PASS: binary, empty, and mode-only changes mark with x, visit with < and >, and complete the bridge');
} finally {
  child?.kill();
  await sleep(300);
  term.dispose();
  rmSync(root, { recursive: true, force: true });
}
