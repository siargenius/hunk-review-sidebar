import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type {
  ExtensionChangeset,
  ExtensionContext,
  ExtensionDiffFile,
  ExtensionReviewNote,
  HunkExtensionAPI,
} from "hunkdiff/extension";
import { hideFullyReviewedFiles } from "../src/hide.ts";
import { installReviewBridge } from "../src/review-progress-bridge.ts";
import * as store from "../src/store.ts";

function file(patch = "before\n", id = "first"): ExtensionDiffFile {
  return {
    id, path: "a.txt", patch, stats: { additions: 1, deletions: 1 },
    metadata: null, agent: null, hunks: [{ index: 0, header: "@@ -1 +1 @@" }],
  };
}

function note(id: string, body: string, parentId?: string): ExtensionReviewNote {
  return {
    id, body, parentId, draft: false,
    fileId: "first", filePath: "a.txt", hunkIndex: 0, line: 1, side: "new",
  };
}

function setup(t: TestContext) {
  const home = fs.mkdtempSync(join(tmpdir(), "bridge test "));
  const output = join(home, ".cache/hunk/review-progress", `${process.pid}.json`);
  const previous = process.env.HOME;
  process.env.HOME = home;
  store.resetReviewed();
  store.setHideReviewedFiles(false);
  const buses: EventEmitter[] = [];
  t.after(() => {
    for (const bus of buses) bus.emit("shutdown");
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  function register(current = store) {
    const transforms: ((changeset: ExtensionChangeset, ctx: ExtensionContext) => ExtensionChangeset)[] = [];
    const bus = Object.assign(new EventEmitter(), {
      transformChangeset: (transform: typeof transforms[number]) => transforms.push(transform),
    });
    buses.push(bus);
    bus.on("changeset_loaded", ({ changeset }) => {
      current.noteFiles(changeset.files);
      current.reconcile(changeset.files);
    });
    installReviewBridge(bus as unknown as HunkExtensionAPI, current);
    bus.transformChangeset((changeset, ctx) => hideFullyReviewedFiles(changeset, ctx.notify));
    return {
      load(files = [file()], cwd = home, title = "Diff") {
        const ctx = { cwd, notify: () => {} };
        let changeset: ExtensionChangeset = { id: "diff", sourceLabel: "test", title, files };
        for (const transform of transforms) changeset = transform(changeset, ctx);
        bus.emit("changeset_loaded", { changeset }, ctx);
      },
      save: (note: ExtensionReviewNote) => bus.emit("note_created", { note }),
      change: (note: ExtensionReviewNote, kind = "created") =>
        bus.emit("note_changed", { note, kind }),
      edit: (note: ExtensionReviewNote) => bus.emit("note_edited", { note }),
      shutdown: () => bus.emit("shutdown"),
    };
  }
  const read = () => JSON.parse(fs.readFileSync(output, "utf8"));
  return { register, read, output, home };
}

test("a stale file with the same PID cannot seed a review", (t) => {
  const { register, read, output, home } = setup(t);
  fs.mkdirSync(join(home, ".cache/hunk/review-progress"), { recursive: true });
  fs.writeFileSync(output, JSON.stringify({ identity: "old", all_reviewed: true }));
  const bus = register();
  assert.equal(fs.existsSync(output), false);
  bus.load();
  assert.notEqual(read().identity, "old");
  assert.equal(read().all_reviewed, false);
});

test("latest file keeps the question through a clear", (t) => {
  const { register, read } = setup(t);
  const bus = register();
  bus.load();
  const question = note("q", "?why");
  const agent = note("a", "answer", "q");
  const first = note("r1", "reply", "q");
  const second = note("r2", "reply", "a");
  const request = note("n", " ?check");
  bus.save(question);
  bus.change(agent);
  bus.save(first);
  bus.save(second);
  bus.save(request);
  bus.save(question);
  bus.edit({ ...question, draft: true });
  bus.save({ ...note("d", "?draft"), draft: true });
  bus.edit({ ...question, body: "edited" });
  bus.change({ ...question, body: "edited" }, "updated");
  for (const item of [question, agent, first, second, request]) bus.change(item, "removed");
  store.toggleHunk(file().path, file().hunks![0]);

  const last = read();
  assert.equal(last.version, 2);
  assert.deepEqual(last.notes.map((n: { id: string }) => n.id), ["q", "r1", "r2", "n"]);
  assert.deepEqual(last.notes.map((n: { thread: string }) => n.thread), ["q", "q", "q", "n"]);
  assert.equal(last.all_reviewed, true);
  assert.equal(JSON.stringify(last).includes("why"), false);
  assert.deepEqual(last.notes.map((n: { startsQuestion: boolean }) => n.startsQuestion), [true, false, false, false]);
  assert.deepEqual(last.parents, [
    { id: "q", parent: null }, { id: "a", parent: "q" },
    { id: "r1", parent: "q" }, { id: "r2", parent: "a" }, { id: "n", parent: null },
  ]);
});

test("same patch keeps history and changed patch clears it", (t) => {
  const { register, read, home } = setup(t);
  const bus = register();
  bus.load();
  bus.save(note("q", "?why"));
  store.toggleFile(file());
  const first = read();
  assert.equal(first.patch, createHash("sha256").update(JSON.stringify([["a.txt", "before\n"]])).digest("hex"));
  bus.load([file("before\n", "second")]);
  assert.equal(read().identity, first.identity);
  assert.deepEqual(read().notes, first.notes);
  assert.equal(read().all_reviewed, true);

  bus.load([file("after\n")]);
  const second = read();
  assert.notEqual(second.identity, first.identity);
  assert.notEqual(second.patch, first.patch);
  assert.deepEqual(second.notes, []);
  assert.equal(second.all_reviewed, false);
  assert.equal(store.getState().reviewed.size, 0);
  bus.save(note("r", "reply", "q"));
  assert.deepEqual(read().notes, [{ id: "r", thread: "q", startsQuestion: false }]);
  bus.load();
  const third = read();
  assert.equal(third.patch, first.patch);
  assert.equal(new Set([first.identity, second.identity, third.identity]).size, 3);
  assert.deepEqual(third.notes, []);
  bus.load([file()], home, "New title");
  assert.notEqual(read().identity, third.identity);
  const fourth = read();
  bus.load([file()], join(home, "other"), "New title");
  assert.notEqual(read().identity, fourth.identity);
});

test("hiding and showing reviewed files keeps the full patch and history", (t) => {
  const { register, read } = setup(t);
  const bus = register();
  const files = [file(), { ...file(), path: "b.txt" }];
  bus.load(files);
  bus.save(note("q", "?why"));
  store.toggleFile(files[0]);
  const first = read();

  store.setHideReviewedFiles(true);
  bus.load(files);
  assert.deepEqual(store.getLatestFiles(), [files[1]]);
  assert.equal(read().identity, first.identity);
  assert.equal(read().patch, first.patch);
  assert.deepEqual(read().notes, first.notes);
  assert.equal(store.isFileFullyReviewed(files[0]), true);
  store.toggleFile(files[1]);
  assert.equal(read().all_reviewed, false);

  store.setHideReviewedFiles(false);
  assert.equal(read().all_reviewed, false);
  bus.load(files);
  assert.equal(read().identity, first.identity);
  assert.deepEqual(read().notes, first.notes);
  assert.equal(read().all_reviewed, true);
});

test("a changed hidden file loses its mark before filtering", (t) => {
  const { register, read } = setup(t);
  const bus = register();
  const files = [file(), { ...file(), path: "b.txt" }];
  bus.load(files);
  bus.save(note("q", "?why"));
  store.toggleFile(files[0]);
  const first = read();
  store.setHideReviewedFiles(true);
  bus.load(files);
  assert.deepEqual(store.getLatestFiles(), [files[1]]);

  const changed = [file("after\n"), files[1]];
  bus.load(changed);
  assert.deepEqual(store.getLatestFiles(), changed);
  assert.notEqual(read().identity, first.identity);
  assert.notEqual(read().patch, first.patch);
  assert.deepEqual(read().notes, []);
  assert.equal(store.getState().reviewed.size, 0);
  assert.equal(read().all_reviewed, false);
});

test("reconciliation cannot publish the previous diff", (t) => {
  const { register, read } = setup(t);
  const bus = register();
  bus.load([file(), { ...file(), path: "b.txt" }]);
  store.toggleFile(file());
  store.toggleFile({ ...file(), path: "b.txt" });
  const first = read();
  const writes: unknown[] = [];
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    rename(from, to);
    writes.push(read());
  });
  bus.load();
  assert.equal(writes.length, 1);
  assert.notEqual(read().identity, first.identity);
  assert.equal(read().all_reviewed, false);
});

test("an unresolved parent blocks completion", (t) => {
  const { register, output, read } = setup(t);
  const bus = register();
  bus.load();
  bus.save(note("q", "?why"));
  bus.save(note("r", "reply", "a"));
  assert.equal(fs.existsSync(output), false);
  store.toggleFile(file());
  assert.equal(fs.existsSync(output), false);
  bus.change(note("a", "answer", "q"));
  assert.deepEqual(read().notes, [
    { id: "q", thread: "q", startsQuestion: true },
    { id: "r", thread: "q", startsQuestion: false },
  ]);
  assert.equal(read().all_reviewed, true);
});

test("failed removal invalidates completion until the missing parent arrives", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { register, read, output } = setup(t);
  const bus = register();
  bus.load();
  bus.save(note("q", "?why"));
  store.toggleFile(file());
  const completed = read();
  assert.equal(completed.all_reviewed, true);

  const remove = t.mock.method(fs, "rmSync", () => { throw new Error("blocked"); });
  const rename = t.mock.method(fs, "renameSync");
  bus.save(note("r", "reply", "a"));
  assert.equal(rename.mock.callCount(), 1);
  assert.equal(rename.mock.calls[0].arguments[1], output);
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(read(), null);
  t.mock.timers.tick(15000);
  assert.equal(read(), null);

  bus.change(note("a", "answer", "q"));
  assert.equal(read().identity, completed.identity);
  assert.equal(read().all_reviewed, true);
  assert.deepEqual(read().notes, [
    { id: "q", thread: "q", startsQuestion: true },
    { id: "r", thread: "q", startsQuestion: false },
  ]);
  remove.mock.restore();
  bus.shutdown();
  t.mock.timers.tick(15000);
  assert.equal(fs.existsSync(output), false);
});

test("a new registry in the same process keeps the history", async (t) => {
  for (const shutdownFirst of [true, false]) {
    await t.test(shutdownFirst ? "old shutdown first" : "new startup first", async (t) => {
      t.mock.timers.enable({ apis: ["setInterval"] });
      const { register, read, output } = setup(t);
      const old = register();
      old.load();
      old.save(note("q", "?why"));
      old.change(note("a", "answer", "q"));
      old.save(note("r", "reply", "a"));
      store.toggleFile(file());
      const first = read();
      if (shutdownFirst) old.shutdown();
      const replacement = await import(`../src/store.ts?replacement=${shutdownFirst}`);
      const next = register(replacement);
      next.load();
      if (!shutdownFirst) old.shutdown();
      old.save(note("stale", "?old"));
      old.load([file("old")]);
      assert.equal(read().identity, first.identity);
      assert.deepEqual(read().notes, first.notes);
      assert.equal(read().all_reviewed, true);
      next.save(note("r2", "reply", "a"));
      assert.equal(read().notes.at(-1).thread, "q");
      const writes = t.mock.method(fs, "renameSync");
      store.toggleFile(file());
      assert.equal(writes.mock.callCount(), 0);
      replacement.toggleFile(file());
      assert.equal(writes.mock.callCount(), 1);
      t.mock.timers.tick(15000);
      assert.equal(writes.mock.callCount(), 2);
      next.shutdown();
      assert.equal(fs.existsSync(output), false);
    });
  }
});

test("only the current visible diff can finish", (t) => {
  const { register, read } = setup(t);
  const bus = register();
  bus.load([]);
  assert.equal(read().all_reviewed, false);
  const rename: ExtensionDiffFile = { ...file(), changeType: "rename-pure", hunks: [] };
  const binary = { ...file(), path: "b.bin", isBinary: true, hunks: [] };
  bus.load([rename, binary]);
  assert.equal(read().files[0].complete, true);
  assert.equal(read().all_reviewed, false);
  store.toggleFile(binary);
  assert.equal(read().all_reviewed, true);
  store.toggleFile(binary);
  assert.equal(read().all_reviewed, false);
  store.setHideReviewedFiles(true);
  bus.load([rename]);
  assert.equal(read().hidden, true);
  assert.equal(read().all_reviewed, false);
  store.setHideReviewedFiles(false);
  assert.equal(read().all_reviewed, false);
  bus.load([rename]);
  assert.equal(read().all_reviewed, true);
});

test("a failed cleanup cannot stop the timer", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { register, read, output } = setup(t);
  const bus = register();
  bus.load();
  const previous = fs.readFileSync(output);
  const fail = t.mock.method(fs, "writeFileSync", () => { throw new Error("blocked"); });
  const cleanup = t.mock.method(fs, "rmSync", () => { throw new Error("blocked"); });
  t.mock.timers.tick(15000);
  assert.deepEqual(fs.readFileSync(output), previous);
  cleanup.mock.restore();
  bus.save(note("q", "?why"));
  fail.mock.restore();
  t.mock.timers.tick(15000);
  assert.deepEqual(read().notes, [{ id: "q", thread: "q", startsQuestion: true }]);
});

test("publish is atomic", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { register, read, output } = setup(t);
  const bus = register();
  bus.load();
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  const previous = fs.readFileSync(output);
  const fail = t.mock.method(fs, "writeFileSync", () => { throw new Error("blocked"); });
  bus.save(note("q", "?why"));
  assert.deepEqual(fs.readFileSync(output), previous);
  fail.mock.restore();
  bus.save(note("r", "reply", "q"));
  assert.deepEqual(read().notes.map((n: { id: string }) => n.id), ["q", "r"]);
  const rename = t.mock.method(fs, "renameSync", () => { throw new Error("blocked"); });
  bus.save(note("n", "request"));
  assert.equal(read().notes.length, 2);
  rename.mock.restore();
  t.mock.timers.tick(15000);
  assert.equal(read().notes.length, 3);
  bus.shutdown();
  t.mock.timers.tick(15000);
  assert.equal(fs.existsSync(output), false);
});
