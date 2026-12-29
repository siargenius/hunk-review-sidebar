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

  function threadRoot(id: string): string | undefined {
    const visited = new Set<string>();
    while (!visited.has(id)) {
      visited.add(id);
      const parent = parents.get(id);
      if (parent === null) return id;
      if (parent === undefined) return undefined;
      id = parent;
    }
    return undefined;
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
      const notes: RecordOfNote[] = [];
      for (const [id, startsQuestion] of userNotes) {
        const thread = threadRoot(id);
        if (thread === undefined) return undefined;
        notes.push({ id, thread, startsQuestion });
      }
      return {
        notes,
        parents: Array.from(parents, ([id, parent]) => ({ id, parent })),
      };
    },
  };
}
