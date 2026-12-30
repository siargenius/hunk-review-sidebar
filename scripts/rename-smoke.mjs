import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTerminal } from './bridge-smoke.mjs';

await withTerminal(async ({ root, cwd, run, start, sidebar, until }) => {
  run('git', ['init', '-q']);
  writeFileSync(join(cwd, 'hello.txt'), 'before\n');
  writeFileSync(join(cwd, 'original.txt'), 'unchanged content\n');
  run('git', ['add', '.']);
  run('git', ['-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'fixture']);
  writeFileSync(join(cwd, 'hello.txt'), 'after\n');
  run('git', ['mv', 'original.txt', 'renamed.txt']);
  writeFileSync(join(root, 'notes.json'), JSON.stringify({ files: [{ path: 'hello.txt', annotations: [
    { summary: 'SIDECAR_NOTE', rationale: 'Details stay visible in the combined pane.', newRange: [1, 1] },
  ] }] }));
  const child = start(['diff', 'HEAD', '--sidebar']);
  await until(() => sidebar().includes('1/2 reviewed') && sidebar().includes('▣ R renamed.txt'), 'pure rename starts reviewed');
  child.write('x');
  await until(() => sidebar().includes('2/2 reviewed'), 'text review completes changeset including pure rename');
  child.write('x');
  await until(() => sidebar().includes('1/2 reviewed'), 'unmark text change');
  child.write('\x1b[<0;5;3M');
  await sleep(100);
  child.write('\x1b[<0;5;3m');
  await until(() => sidebar().includes('0/1 reviewed') && !sidebar().includes('renamed.txt'), 'hide reviewed filters the pure rename');
  child.write('r');
  await sleep(600);
  assert.ok(!sidebar().includes('renamed.txt'), 'filtered rename stays hidden on the next reload');
  assert.ok(sidebar().includes('0/1 reviewed'));
  console.log('PASS: real Git pure rename auto-review, 2/2 completion, hiding, and repeated reload');
});
