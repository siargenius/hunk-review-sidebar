import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionChangeset, HunkExtensionAPI } from "hunkdiff/extension";
import { createProgressNotes } from "./progress-notes.ts";

type Store = typeof import("./store.ts");
const slot = Symbol.for("hunk-review-sidebar.progress");

function reviewState(output: string) {
  return {
    output,
    notes: createProgressNotes(),
    revision: 0,
    identity: "",
    title: "",
    cwd: "",
    patch: "",
    marks: new Set<string>() as ReadonlySet<string>,
    stop: () => {},
  };
}

function removeFile(path: string): boolean {
  try {
    fs.rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

function replaceFile(output: string, value: object | null) {
  const temporary = `${output}.${randomUUID()}.tmp`;
  try {
    if (value !== null) fs.mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, output);
  } catch {
    removeFile(temporary);
  }
}

function invalidate(output: string) {
  if (!removeFile(output)) replaceFile(output, null);
}

function restoreMarks(store: Store, files: ExtensionChangeset["files"], marks: ReadonlySet<string>) {
  store.resetReviewed();
  for (const file of files) {
    if (marks.has(store.fileKey(file.path))) store.toggleFile(file);
    for (const hunk of store.hunksFor(file)) {
      if (marks.has(store.hunkKey(file.path, hunk))) store.toggleHunk(file.path, hunk);
    }
  }
}

export function installReviewBridge(hunk: HunkExtensionAPI, store: Store): void {
  if (!process.env.HOME) return;
  const directory = join(process.env.HOME, ".cache/hunk/review-progress");
  const output = join(directory, `${process.pid}.json`);
  const host = process as typeof process & { [slot]?: ReturnType<typeof reviewState> };
  const previous = host[slot];
  previous?.stop();
  if (previous?.output !== output) invalidate(output);
  const state = previous?.output === output ? previous : reviewState(output);
  host[slot] = state;
  let active = true;
  let loaded: ExtensionChangeset | undefined;
  let visible = false;
  let fullFileCount = 0;
  let pending = false;
  let latest = store.getLatestFiles();

  function publish() {
    if (!active || pending || !loaded || latest !== store.getLatestFiles()) return;
    const history = state.notes.snapshot();
    if (!history) {
      invalidate(output);
      return;
    }
    const files = loaded.files.map(file => ({
      path: file.path,
      ...store.fileProgress(file),
      complete: store.isFileFullyReviewed(file),
    }));
    const hidden = store.getState().hideReviewedFiles;
    const value = {
      version: 2,
      revision: state.revision,
      pid: process.pid,
      cwd: state.cwd,
      title: state.title,
      identity: state.identity,
      patch: state.patch,
      updated_at: new Date().toISOString(),
      hidden,
      files,
      all_reviewed: visible && !hidden && files.length > 0 && files.every(file => file.complete),
      ...history,
    };
    replaceFile(output, value);
  }

  function update() {
    state.revision++;
    publish();
  }

  const unsubscribe = store.subscribe(() => {
    if (pending || !loaded) return;
    if (latest !== store.getLatestFiles()) {
      invalidate(output);
      return;
    }
    state.marks = store.getState().reviewed;
    update();
  });
  const timer = setInterval(() => {
    try {
      publish();
    } catch {}
  }, 15000);
  state.stop = () => {
    if (!active) return;
    active = false;
    clearInterval(timer);
    unsubscribe();
    invalidate(output);
  };

  function prepare(changeset: ExtensionChangeset, cwd: string) {
    pending = true;
    fullFileCount = changeset.files.length;
    const patch = createHash("sha256")
      .update(JSON.stringify(Array.from(changeset.files, file => [file.path, file.patch])))
      .digest("hex");
    if (state.cwd !== cwd || state.title !== changeset.title || state.patch !== patch) {
      invalidate(output);
      if (state.identity) state.notes.reset();
      state.identity = randomUUID();
      state.cwd = cwd;
      state.title = changeset.title;
      state.patch = patch;
      store.resetReviewed();
      state.marks = store.getState().reviewed;
      store.noteFiles(changeset.files);
    }
  }

  hunk.transformChangeset((changeset, ctx) => {
    if (active) prepare(changeset, ctx.cwd);
    return changeset;
  });

  hunk.on("changeset_loaded", ({ changeset }, ctx) => {
    if (!active) return;
    if (!pending) prepare(changeset, ctx.cwd);
    if (!loaded && state.marks !== store.getState().reviewed) {
      restoreMarks(store, changeset.files, state.marks);
    }
    state.marks = store.getState().reviewed;
    latest = store.getLatestFiles();
    visible = !store.getState().hideReviewedFiles && changeset.files.length === fullFileCount;
    loaded = changeset;
    pending = false;
    update();
  });

  hunk.on("note_created", ({ note }) => {
    if (!active || note.draft) return;
    state.notes.created(note);
    update();
  });
  hunk.on("note_changed", ({ note }) => {
    if (!active) return;
    state.notes.link(note.id, note.parentId);
    update();
  });
  hunk.on("shutdown", state.stop);
}
