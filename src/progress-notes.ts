import type { ExtensionReviewNote } from "hunkdiff/extension";

type RecordOfNote = { id: string; thread: string; startsQuestion: boolean };
type ProgressSnapshot = {
  notes: RecordOfNote[];
  parents: { id: string; parent: string | null }[];
};

export interface ProgressNotes {
  link(id: string, parentId?: string): void;
  created(note: ExtensionReviewNote): void;
  reset(): void;
  snapshot(): ProgressSnapshot | undefined;
}

export function createProgressNotes(): ProgressNotes {
  const parents = new Map<string, string | null>();
  const userNotes = new Map<string, boolean>();

  function link(id: string, parentId?: string): void {
    if (!parents.has(id)) parents.set(id, parentId ?? null);
  }

  function resolveRoots() {
    const roots = new Map<string, string | undefined>();
    for (const id of parents.keys()) {
      const chain = new Set<string>();
      let current = id;
      while (!roots.has(current) && !chain.has(current)) {
        chain.add(current);
        const parent = parents.get(current);
        if (parent === null) {
          roots.set(current, current);
          break;
        }
        if (parent === undefined) break;
        current = parent;
      }
      const root = roots.get(current);
      for (const member of chain) roots.set(member, root);
    }
    return roots;
  }

  return {
    link,
    created(note) {
      if (note.draft || userNotes.has(note.id)) return;
      link(note.id, note.parentId);
      userNotes.set(note.id, note.body.startsWith("?"));
    },
    reset() {
      userNotes.clear();
    },
    snapshot() {
      const roots = resolveRoots();
      const notes: RecordOfNote[] = [];
      for (const [id, startsQuestion] of userNotes) {
        const thread = roots.get(id);
        if (thread === undefined) return undefined;
        notes.push({ id, thread, startsQuestion });
      }
      const links: ProgressSnapshot["parents"] = [];
      for (const [id, parent] of parents) {
        if (roots.get(id) !== undefined) links.push({ id, parent });
      }
      return { notes, parents: links };
    },
  };
}
