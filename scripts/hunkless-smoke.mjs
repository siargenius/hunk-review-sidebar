import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTerminal } from './bridge-smoke.mjs';

await withTerminal(async ({ cwd, run, start, screen, sidebar, until, bridge }) => {
  const git = (...args) => run('git', ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', ...args]);
  git('init', '-q');
  mkdirSync(join(cwd, 'a'));
  writeFileSync(join(cwd, 'aaa.txt'), 'before\n');
  writeFileSync(join(cwd, 'a/pure.txt'), 'unchanged content\n');
  writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0, 1, 2, 0]));
  writeFileSync(join(cwd, 'script.sh'), 'echo hi\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  writeFileSync(join(cwd, 'aaa.txt'), 'after\n');
  mkdirSync(join(cwd, 'b'));
  git('mv', 'a/pure.txt', 'b/pure.txt');
  writeFileSync(join(cwd, 'blob.bin'), Buffer.from([0, 3, 4, 0]));
  writeFileSync(join(cwd, 'empty.txt'), '');
  chmodSync(join(cwd, 'script.sh'), 0o755);
  git('add', '-A');

  const progress = count => until(() => sidebar().includes(`${count}/5 reviewed`), `${count}/5 reviewed`);
  const child = start(['diff', 'HEAD', '--sidebar']);
  await until(() => sidebar().includes('1/5 reviewed') && sidebar().includes('▣ R pure.txt'), 'pure move starts reviewed');
  await until(() => bridge()?.all_reviewed === false, 'bridge reports pending changes');
  child.write('x');
  await progress(2);
  async function markNextHunklessFile(count) {
    child.write('>');
    await sleep(300);
    child.write('x');
    await progress(count);
  }
  for (const count of [3, 4, 5]) await markNextHunklessFile(count);
  for (const name of ['blob.bin', 'empty.txt', 'script.sh']) {
    assert.match(sidebar(), new RegExp(`▣ [MAD] ${name.replace('.', '\\.')}`), `${name} shows as complete`);
  }
  await until(() => bridge()?.all_reviewed === true, 'bridge reports all_reviewed after every change is marked');
  child.write('X');
  await until(() => sidebar().includes('4/5 reviewed'), 'X unmarks the selected hunkless file');
  await until(() => bridge()?.all_reviewed === false, 'bridge drops all_reviewed after unmarking');
  const textRow = screen().split('\n').findIndex(line => line.slice(0, 34).includes('aaa.txt'));
  child.write(`\x1b[<0;10;${textRow + 1}M`);
  await sleep(100);
  child.write(`\x1b[<0;10;${textRow + 1}m`);
  await sleep(300);
  child.write('<');
  await sleep(300);
  child.write('x');
  await until(() => sidebar().includes('5/5 reviewed'), '< returns to the unmarked hunkless file');
  await until(() => bridge()?.all_reviewed === true, 'bridge reports all_reviewed again');
  console.log('PASS: binary, empty, and mode-only changes mark with x, visit with < and >, and complete the bridge');
});
