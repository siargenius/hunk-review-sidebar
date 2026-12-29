import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionReviewNote } from "hunkdiff/extension";
import { createProgressNotes } from "../src/progress-notes.ts";

function note(id: string, body: string, parentId?: string): ExtensionReviewNote {
  return {
    id, body, parentId, draft: false,
    fileId: "file", filePath: "src/a.ts", hunkIndex: 0, side: "new", line: 12,
  };
}

test("user questions follow the root through agent replies", () => {
  const history = createProgressNotes();
  history.link("a");
  history.created(note("q", "?Why", "a"));
  history.link("b", "q");
  history.created(note("r", "Thanks", "b"));
  history.created(note("n", "Check this"));

  const snapshot = history.snapshot();
  assert.ok(snapshot);
  assert.deepEqual(snapshot.notes, [
    { id: "q", thread: "a", startsQuestion: true },
    { id: "r", thread: "a", startsQuestion: false },
    { id: "n", thread: "n", startsQuestion: false },
  ]);
  assert.deepEqual(snapshot.parents, [
    { id: "a", parent: null },
    { id: "q", parent: "a" },
    { id: "b", parent: "q" },
    { id: "r", parent: "b" },
    { id: "n", parent: null },
  ]);
});

test("first save wins", () => {
  const history = createProgressNotes();
  history.created(note("q", "?Why"));
  history.created(note("q", "Changed"));
  history.created({ ...note("d", "?Draft"), draft: true });
  history.created(note("n", " ?Why"));

  assert.deepEqual(history.snapshot()?.notes, [
    { id: "q", thread: "q", startsQuestion: true },
    { id: "n", thread: "n", startsQuestion: false },
  ]);
});

test("late parent preserves arrival order", () => {
  const history = createProgressNotes();
  history.link("a");
  history.created(note("r", "Reply", "b"));
  history.created(note("n", "Check this"));
  assert.equal(history.snapshot(), undefined);

  history.link("b", "a");
  assert.deepEqual(history.snapshot()?.notes, [
    { id: "r", thread: "a", startsQuestion: false },
    { id: "n", thread: "n", startsQuestion: false },
  ]);
});

test("a cycle or a missing parent leaves the snapshot unresolved", () => {
  const cycle = createProgressNotes();
  cycle.created(note("r", "Reply", "b"));
  cycle.link("b", "r");
  assert.equal(cycle.snapshot(), undefined);

  const missing = createProgressNotes();
  missing.created(note("r", "Reply", "b"));
  missing.link("b", "a");
  assert.equal(missing.snapshot(), undefined);
});

test("a changeset reset keeps links even when a reply is unresolved", () => {
  const history = createProgressNotes();
  history.created(note("q", "?Why", "a"));
  history.reset();
  history.link("a");
  history.created(note("r", "Reply", "q"));
  assert.deepEqual(history.snapshot()?.notes, [
    { id: "r", thread: "a", startsQuestion: false },
  ]);
});

test("a reset excludes broken chains until their roots are known", () => {
  const history = createProgressNotes();
  history.created(note("old", "Reply", "agent"));
  history.link("agent", "missing");
  history.link("a", "b");
  history.link("b", "a");
  history.link("child", "a");
  assert.equal(history.snapshot(), undefined);

  history.reset();
  history.created(note("q", "?Why"));
  assert.deepEqual(history.snapshot(), {
    notes: [{ id: "q", thread: "q", startsQuestion: true }],
    parents: [{ id: "q", parent: null }],
  });

  history.created(note("r", "Reply", "old"));
  assert.equal(history.snapshot(), undefined);
  history.link("missing");
  assert.deepEqual(history.snapshot()?.parents, [
    { id: "old", parent: "agent" },
    { id: "agent", parent: "missing" },
    { id: "q", parent: null },
    { id: "r", parent: "old" },
    { id: "missing", parent: null },
  ]);
  assert.equal(history.snapshot()?.notes[1].thread, "missing");
});
