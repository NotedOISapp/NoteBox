export type BoxSelections = Record<string, string[]>;

export function mergeBoxSelection(current: BoxSelections, boxId: string, noteIds: string[]): BoxSelections {
  return {
    ...current,
    [boxId]: [...new Set([...(current[boxId] ?? []), ...noteIds])],
  };
}

export function toggleBoxSelection(
  current: BoxSelections,
  boxId: string,
  noteId: string,
  protectedNoteId: string,
): BoxSelections {
  if (noteId === protectedNoteId) return current;
  const selected = new Set(current[boxId] ?? []);
  if (selected.has(noteId)) selected.delete(noteId);
  else selected.add(noteId);
  return { ...current, [boxId]: [...selected] };
}

export function selectedNoteIds(current: BoxSelections): string[] {
  return [...new Set(Object.values(current).flat())];
}
