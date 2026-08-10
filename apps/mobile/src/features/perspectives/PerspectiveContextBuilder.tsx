import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { ThemedText } from '@/components/themed-text';
import { api, SearchMatch } from '@/services/api';
import { mergeBoxSelection, selectedNoteIds, toggleBoxSelection } from './contextSelection';

interface ContextNote {
  id: string;
  boxId: string;
  body: string;
  createdAt: string;
  receiptsCount?: number;
  peopleIds?: string[];
}

interface ContextBox { id: string; name: string }
interface ContextPerson { id: string; name: string }
type ReceiptUiState = 'eligible_included' | 'unresolved_authorization' | 'unresolved_processing' | 'blocked_security' | 'invalid_or_orphaned';
interface ContextReceipt { id: string; noteId: string; state: ReceiptUiState }

export interface PerspectiveContextIntent {
  selectedNoteIds: string[];
  excludedReceiptIds: string[];
  requestedPersonIds: string[];
}

interface Props {
  baseNote: ContextNote;
  notes: ContextNote[];
  boxes: ContextBox[];
  people: ContextPerson[];
  canUseAdvancedContext: boolean;
  generating: boolean;
  onAdvancedContextRequired: () => void;
  onGenerate: (intent: PerspectiveContextIntent) => void;
}

const PAGE_SIZE = 20;

export function PerspectiveContextBuilder({ baseNote, notes, boxes, people, canUseAdvancedContext, generating, onAdvancedContextRequired, onGenerate }: Props) {
  const [boxPickerVisible, setBoxPickerVisible] = useState(false);
  const [peoplePickerVisible, setPeoplePickerVisible] = useState(false);
  const [activeBoxId, setActiveBoxId] = useState<string | null>(null);
  const [queryByBox, setQueryByBox] = useState<Record<string, string>>({});
  const [sortByBox, setSortByBox] = useState<Record<string, 'relevance' | 'newest' | 'oldest'>>({});
  const [pageByBox, setPageByBox] = useState<Record<string, number>>({});
  const [dateByBox, setDateByBox] = useState<Record<string, 'any' | '30d' | 'year'>>({});
  const [resultsByBox, setResultsByBox] = useState<Record<string, { results: SearchMatch[]; allIds: string[]; totalCount: number; totalPages: number }>>({});
  const [selectedByBox, setSelectedByBox] = useState<Record<string, string[]>>({ [baseNote.boxId]: [baseNote.id] });
  const [excludedReceiptIds, setExcludedReceiptIds] = useState<string[]>([]);
  const [contextReceipts, setContextReceipts] = useState<ContextReceipt[]>([]);
  const [receiptStatesUnavailable, setReceiptStatesUnavailable] = useState(false);
  const [receiptRefresh, setReceiptRefresh] = useState(0);
  const [selectedPersonIds, setSelectedPersonIds] = useState<string[]>([]);

  const activeBox = boxes.find((box) => box.id === activeBoxId);
  const activeQuery = activeBoxId ? queryByBox[activeBoxId] ?? '' : '';
  const activeSort = activeBoxId ? sortByBox[activeBoxId] ?? (activeQuery ? 'relevance' : 'newest') : 'newest';
  const activePage = activeBoxId ? pageByBox[activeBoxId] ?? 1 : 1;
  const activeDate = activeBoxId ? dateByBox[activeBoxId] ?? 'any' : 'any';
  const activeResults = activeBoxId ? resultsByBox[activeBoxId] ?? { results: [], allIds: [], totalCount: 0, totalPages: 0 } : { results: [], allIds: [], totalCount: 0, totalPages: 0 };
  const selectedIds = useMemo(() => selectedNoteIds(selectedByBox), [selectedByBox]);

  useEffect(() => {
    if (!activeBoxId) return;
    let cancelled = false;
    const dateFrom = activeDate === '30d' ? new Date(Date.now() - 30 * 86_400_000).toISOString() : activeDate === 'year' ? new Date(Date.now() - 365 * 86_400_000).toISOString() : undefined;
    void api.search.query(activeQuery, { boxId: activeBoxId, entityType: 'note', page: activePage, limit: PAGE_SIZE, sort: activeSort, dateFrom, resolveAll: true }).then((response) => {
      if (cancelled) return;
      setResultsByBox((current) => ({ ...current, [activeBoxId]: { results: response.results.filter((result) => result.resultType === 'note'), allIds: response.allResultNoteIds ?? [], totalCount: response.totalCount, totalPages: response.totalPages } }));
    }).catch(() => {
      if (!cancelled) setResultsByBox((current) => ({ ...current, [activeBoxId]: { results: [], allIds: [], totalCount: 0, totalPages: 0 } }));
    });
    return () => { cancelled = true; };
  }, [activeBoxId, activeDate, activePage, activeQuery, activeSort]);

  useEffect(() => {
    let cancelled = false;
    setReceiptStatesUnavailable(false);
    void Promise.all(selectedIds.map(async (noteId) => {
      const attached = await api.receipts.list(noteId);
      return Promise.all(attached.map(async (receipt): Promise<ContextReceipt> => {
        if (receipt.scanStatus === 'pending') return { id: receipt.id, noteId, state: 'unresolved_processing' };
        if (receipt.scanStatus !== 'clean') return { id: receipt.id, noteId, state: 'blocked_security' };
        const ocr = await api.receipts.getOcr(receipt.id);
        if (ocr.status !== 'ready') return { id: receipt.id, noteId, state: ocr.status === 'blocked' || ocr.status === 'unavailable' ? 'blocked_security' : 'unresolved_processing' };
        const authorization = await api.receipts.getAiAuthorization(receipt.id);
        return { id: receipt.id, noteId, state: authorization.authorized ? 'eligible_included' : 'unresolved_authorization' };
      }));
    })).then((groups) => {
      if (!cancelled) setContextReceipts(groups.flat());
    }).catch(() => {
      if (!cancelled) { setContextReceipts([]); setReceiptStatesUnavailable(true); }
    });
    return () => { cancelled = true; };
  }, [receiptRefresh, selectedIds]);

  const includedReceiptCount = contextReceipts.filter((receipt) => receipt.state === 'eligible_included' && !excludedReceiptIds.includes(receipt.id)).length;
  const receiptBlocksGeneration = receiptStatesUnavailable || contextReceipts.some((receipt) => receipt.state !== 'eligible_included' && !excludedReceiptIds.includes(receipt.id));

  const openBox = (boxId: string) => {
    if (boxId !== baseNote.boxId && !canUseAdvancedContext) {
      onAdvancedContextRequired();
      return;
    }
    setBoxPickerVisible(false);
    setActiveBoxId(boxId);
  };

  const toggleNote = (noteId: string) => {
    if (!activeBoxId || noteId === baseNote.id) return;
    setSelectedByBox((current) => toggleBoxSelection(current, activeBoxId, noteId, baseNote.id));
  };

  const selectNotes = (noteIds: string[]) => {
    if (!activeBoxId) return;
    setSelectedByBox((current) => mergeBoxSelection(current, activeBoxId, noteIds));
  };

  if (activeBox) {
    return (
      <View style={styles.container}>
        <View style={styles.headerRow}>
          <ThemedText style={styles.title}>{activeBox.name}</ThemedText>
          <Pressable onPress={() => setActiveBoxId(null)} accessibilityRole="button"><ThemedText style={styles.link}>Done</ThemedText></Pressable>
        </View>
        <ThemedText style={styles.label}>Search this Box</ThemedText>
        <TextInput
          accessibilityLabel="Search this Box"
          value={activeQuery}
          onChangeText={(value) => {
            setQueryByBox((current) => ({ ...current, [activeBox.id]: value }));
            setSortByBox((current) => ({ ...current, [activeBox.id]: value ? 'relevance' : 'newest' }));
            setPageByBox((current) => ({ ...current, [activeBox.id]: 1 }));
          }}
          placeholder="keyword or phrase"
          style={styles.input}
        />
        <View style={styles.controlRow}>
          <Pressable onPress={() => {
            const next = activeDate === 'any' ? '30d' : activeDate === '30d' ? 'year' : 'any';
            setDateByBox((current) => ({ ...current, [activeBox.id]: next }));
            setPageByBox((current) => ({ ...current, [activeBox.id]: 1 }));
          }}><ThemedText style={styles.label}>Date · {activeDate === 'any' ? 'Any time' : activeDate === '30d' ? 'Last 30 days' : 'Last year'}</ThemedText></Pressable>
          {(['relevance', 'newest', 'oldest'] as const).map((sort) => (
            <Pressable key={sort} onPress={() => setSortByBox((current) => ({ ...current, [activeBox.id]: sort }))}>
              <ThemedText style={[styles.chip, activeSort === sort && styles.chipActive]}>{sort === 'relevance' ? 'Most relevant' : sort[0].toUpperCase() + sort.slice(1)}</ThemedText>
            </Pressable>
          ))}
        </View>
        <View style={styles.controlRow}>
          <Pressable onPress={() => selectNotes(activeResults.allIds)}><ThemedText style={styles.link}>Select all {activeResults.totalCount} results</ThemedText></Pressable>
          <Pressable onPress={() => selectNotes(activeResults.results.flatMap((result) => result.noteId ? [result.noteId] : []))}><ThemedText style={styles.link}>Select this page</ThemedText></Pressable>
        </View>
        <ScrollView contentContainerStyle={styles.noteList}>
          {activeResults.results.map((result) => {
            const note = notes.find((item) => item.id === result.noteId);
            if (!note || !result.noteId) return null;
            const selected = (selectedByBox[activeBox.id] ?? []).includes(result.noteId);
            return (
              <Pressable key={result.noteId} onPress={() => toggleNote(result.noteId!)} style={[styles.noteRow, selected && styles.noteRowSelected]} accessibilityRole="checkbox" accessibilityState={{ checked: selected }}>
                <ThemedText style={styles.noteDate}>{new Date(note.createdAt).toLocaleDateString()}</ThemedText>
                <ThemedText numberOfLines={2} style={styles.preview}>{result.snippet}</ThemedText>
                <ThemedText style={styles.meta}>{note.receiptsCount ?? 0} Receipts included</ThemedText>
              </Pressable>
            );
          })}
        </ScrollView>
        {activeResults.totalPages > 1 && <View style={styles.controlRow}>
          <Pressable disabled={activePage <= 1} onPress={() => setPageByBox((current) => ({ ...current, [activeBox.id]: Math.max(1, activePage - 1) }))}><ThemedText style={styles.link}>Previous</ThemedText></Pressable>
          <ThemedText style={styles.meta}>Page {activePage} of {activeResults.totalPages}</ThemedText>
          <Pressable disabled={activePage >= activeResults.totalPages} onPress={() => setPageByBox((current) => ({ ...current, [activeBox.id]: activePage + 1 }))}><ThemedText style={styles.link}>Next</ThemedText></Pressable>
        </View>}
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <ThemedText style={styles.title}>Context</ThemedText>
      <View style={styles.currentRow}><View><ThemedText style={styles.rowTitle}>Current Note</ThemedText><ThemedText style={styles.meta}>Included</ThemedText></View></View>
      {boxes.map((box) => {
        const count = (selectedByBox[box.id] ?? []).filter((id) => id !== baseNote.id).length;
        if (count === 0) return null;
        const boxNoteIds = new Set(selectedByBox[box.id] ?? []);
        const receiptCount = contextReceipts.filter((receipt) => boxNoteIds.has(receipt.noteId) && receipt.state === 'eligible_included' && !excludedReceiptIds.includes(receipt.id)).length;
        return <Pressable key={box.id} onPress={() => openBox(box.id)} style={styles.currentRow}><View><ThemedText style={styles.rowTitle}>{box.name}</ThemedText><ThemedText style={styles.meta}>{count} Notes · {receiptCount} Receipts</ThemedText></View><ThemedText style={styles.link}>Edit</ThemedText></Pressable>;
      })}
      <Pressable onPress={() => setBoxPickerVisible(true)} style={styles.action}><ThemedText style={styles.link}>+ Add Box</ThemedText></Pressable>
      <Pressable onPress={() => canUseAdvancedContext ? setPeoplePickerVisible(true) : onAdvancedContextRequired()} style={styles.action}><ThemedText style={styles.link}>+ Add People</ThemedText></Pressable>
      {selectedPersonIds.map((personId) => {
        const person = people.find((item) => item.id === personId);
        const count = notes.filter((note) => note.peopleIds?.includes(personId)).length;
        return person ? <Pressable key={personId} onPress={() => setPeoplePickerVisible(true)} style={styles.currentRow}><View><ThemedText style={styles.rowTitle}>{person.name}</ThemedText><ThemedText style={styles.meta}>{count} Notes</ThemedText></View><ThemedText style={styles.link}>Edit</ThemedText></Pressable> : null;
      })}
      {contextReceipts.length > 0 && <View style={styles.receiptReview}>
        <ThemedText style={styles.rowTitle}>Receipts</ThemedText>
        {contextReceipts.map((receipt, index) => {
          const excluded = excludedReceiptIds.includes(receipt.id);
          return <View key={receipt.id} style={styles.receiptRow}>
            <View style={{ flex: 1 }}><ThemedText style={styles.rowTitle}>Receipt {index + 1}</ThemedText><ThemedText style={styles.meta}>{excluded ? 'eligible_excluded' : receipt.state}</ThemedText></View>
            {!excluded && receipt.state === 'unresolved_authorization' && <Pressable onPress={() => void api.receipts.authorizeForAi(receipt.id).then(() => setReceiptRefresh((value) => value + 1))}><ThemedText style={styles.link}>Authorize</ThemedText></Pressable>}
            {!excluded && receipt.state === 'unresolved_processing' && <Pressable onPress={() => void api.receipts.requestOcr(receipt.id).then(() => setReceiptRefresh((value) => value + 1))}><ThemedText style={styles.link}>Process</ThemedText></Pressable>}
            <Pressable onPress={() => setExcludedReceiptIds((current) => excluded ? current.filter((id) => id !== receipt.id) : [...current, receipt.id])}><ThemedText style={styles.link}>{excluded ? 'Include' : 'Exclude'}</ThemedText></Pressable>
          </View>;
        })}
      </View>}
      {receiptStatesUnavailable && <ThemedText style={styles.blocked}>Receipt states are unavailable. Generation is blocked until they can be reviewed.</ThemedText>}
      <ThemedText style={styles.meta}>{selectedIds.length} Notes · {Math.max(0, includedReceiptCount)} Receipts included</ThemedText>
      <Pressable disabled={generating || receiptBlocksGeneration} onPress={() => onGenerate({ selectedNoteIds: selectedIds.filter((id) => id !== baseNote.id), excludedReceiptIds, requestedPersonIds: selectedPersonIds })} style={[styles.generate, (generating || receiptBlocksGeneration) && styles.generateDisabled]}>
        <ThemedText style={styles.generateText}>{generating ? 'Generating…' : 'Generate Perspectives'}</ThemedText>
      </Pressable>
      <Modal visible={boxPickerVisible} transparent animationType="slide" onRequestClose={() => setBoxPickerVisible(false)}>
        <Pressable style={styles.backdrop} onPress={() => setBoxPickerVisible(false)}>
          <View style={styles.sheet}>
            <ThemedText style={styles.title}>Add context</ThemedText>
            {boxes.map((box) => <Pressable key={box.id} onPress={() => openBox(box.id)} style={styles.boxRow}><ThemedText style={styles.rowTitle}>{box.name}</ThemedText></Pressable>)}
          </View>
        </Pressable>
      </Modal>
      <Modal visible={peoplePickerVisible} transparent animationType="slide" onRequestClose={() => setPeoplePickerVisible(false)}>
        <Pressable style={styles.backdrop} onPress={() => setPeoplePickerVisible(false)}>
          <View style={styles.sheet}>
            <View style={styles.headerRow}><ThemedText style={styles.title}>Add People</ThemedText><Pressable onPress={() => setPeoplePickerVisible(false)}><ThemedText style={styles.link}>Done</ThemedText></Pressable></View>
            {people.map((person) => {
              const selected = selectedPersonIds.includes(person.id);
              return <Pressable key={person.id} onPress={() => setSelectedPersonIds((current) => selected ? current.filter((id) => id !== person.id) : [...current, person.id])} style={[styles.boxRow, selected && styles.noteRowSelected]} accessibilityRole="checkbox" accessibilityState={{ checked: selected }}><ThemedText style={styles.rowTitle}>{person.name}</ThemedText></Pressable>;
            })}
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { gap: 12 }, headerRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontFamily: Platform.OS === 'web' ? 'Playfair Display' : 'PlayfairDisplay-Bold', fontSize: 18, color: '#2E2A28' },
  rowTitle: { fontFamily: Platform.OS === 'web' ? 'Outfit' : 'Outfit-Medium', fontSize: 14, color: '#2E2A28' },
  currentRow: { minHeight: 54, padding: 12, borderRadius: 14, backgroundColor: '#F6F2EF', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  action: { minHeight: 44, justifyContent: 'center' }, link: { color: '#B76E79', fontWeight: '700' }, meta: { color: '#6F6763', fontSize: 11, marginTop: 3 },
  label: { color: '#6F6763', fontSize: 12, fontWeight: '700' }, input: { minHeight: 44, borderWidth: 1, borderColor: '#D8CEC7', borderRadius: 12, paddingHorizontal: 12, color: '#2E2A28' },
  controlRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 }, chip: { color: '#6F6763', fontSize: 11 }, chipActive: { color: '#B76E79', fontWeight: '700' },
  noteList: { gap: 8 }, noteRow: { padding: 12, borderRadius: 14, backgroundColor: '#F6F2EF', borderWidth: 1, borderColor: 'transparent' }, noteRowSelected: { borderColor: '#B76E79' },
  noteDate: { color: '#6F6763', fontSize: 10, fontWeight: '700' }, preview: { color: '#2E2A28', fontSize: 13, lineHeight: 18, marginTop: 4 },
  generate: { minHeight: 48, borderRadius: 24, backgroundColor: '#B76E79', justifyContent: 'center', alignItems: 'center' }, generateText: { color: '#FFF', fontWeight: '700' },
  generateDisabled: { opacity: 0.45 }, receiptReview: { gap: 8 }, receiptRow: { minHeight: 48, padding: 10, borderRadius: 12, backgroundColor: '#F6F2EF', flexDirection: 'row', alignItems: 'center', gap: 10 }, blocked: { color: '#9A3647', fontSize: 11 },
  backdrop: { flex: 1, backgroundColor: 'rgba(46,42,40,0.4)', justifyContent: 'flex-end' }, sheet: { backgroundColor: '#FBF8F5', borderTopLeftRadius: 28, borderTopRightRadius: 28, padding: 24, gap: 8 },
  boxRow: { minHeight: 48, borderBottomWidth: 1, borderBottomColor: '#D8CEC7', justifyContent: 'center' },
});
