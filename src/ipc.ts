import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { LECTURE_TYPES, OLD_LECTURE_TYPES } from './lectureDoc.js';
import type { TextRun } from './lectureText.js';
import type { VisionLine } from './ocrText.js';
import type {
  AnkiConnectStatus,
  AnkiImportResult,
  CardCritique,
  CardWithState,
  CoveredSentence,
  CurateLoopResult,
  DraftCard,
  FsrsOptimizationReport,
  KimiTestResult,
  Lecture,
  LectureMark,
  MaterialMapResult,
  OcclusionMask,
  PluginSummary,
  PublicSettings,
  DrillPlan,
  DrillVerdict,
  QuestionDraft,
  RawDeckPayload,
  ReviewRating,
  SaveRawResult,
  SearchHit,
  SettingsPatch,
  SplitCardInput,
  SplitCardResult,
  StoredMediaRef,
  StudyStatsPayload,
  SyncReport,
  TutorMessage,
  TutorResponse,
  UndoResult,
  WorkspaceOverview,
} from './types.js';

export const ipc = {
  getOverview: () => invoke<WorkspaceOverview>('get_overview'),

  getCards: (deckId?: string, mode: 'all' | 'due' | 'leeches' = 'all') =>
    invoke<CardWithState[]>('get_cards', { deckId: deckId ?? null, mode }),

  searchCards: (query: string) => invoke<SearchHit[]>('search_cards', { query }),

  reviewCard: (cardId: string, rating: ReviewRating, durationMs: number) =>
    invoke<CardWithState>('review_card', { cardId, rating, durationMs }),

  undoLastReview: () => invoke<UndoResult | null>('undo_last_review'),

  createDeck: (deckId: string, title: string) =>
    invoke<{ deckId: string; filePath: string }>('create_deck', { deckId, title }),

  addCard: (payload: {
    deckId: string;
    deckTitle?: string;
    question: string;
    answer: string;
    hint?: string;
    source?: string;
  }) =>
    invoke<CardWithState>('add_card', {
      deckId: payload.deckId,
      deckTitle: payload.deckTitle ?? null,
      question: payload.question,
      answer: payload.answer,
      hint: payload.hint ?? null,
      source: payload.source ?? null,
    }),

  addCoveredSentence: (deckId: string, s: CoveredSentence) =>
    invoke<CardWithState>('add_covered_sentence', { deckId, ...s }),

  critiqueCoveredSentence: (s: CoveredSentence) =>
    invoke<CardCritique>('critique_covered_sentence', { ...s }),

  updateCard: (
    cardId: string,
    patch: {
      question?: string | null;
      answer?: string | null;
      hint?: string | null;
      source?: string | null;
      depends?: string[] | null;
    }
  ) =>
    invoke<CardWithState>('update_card', {
      cardId,
      question: patch.question ?? null,
      answer: patch.answer ?? null,
      hint: patch.hint ?? null,
      source: patch.source ?? null,
      depends: patch.depends ?? null,
    }),

  deleteCard: (cardId: string) => invoke<boolean>('delete_card', { cardId }),

  restoreCard: (cardId: string) => invoke<CardWithState>('restore_card', { cardId }),

  getDeckRaw: (deckId: string) => invoke<RawDeckPayload>('get_deck_raw', { deckId }),

  saveDeckRaw: (deckId: string, content: string, expectedHash?: string) =>
    invoke<SaveRawResult>('save_deck_raw', {
      deckId,
      content,
      expectedHash: expectedHash ?? null,
    }),

  importAnki: (collectionPath?: string) =>
    invoke<AnkiImportResult>('import_anki', { collectionPath: collectionPath ?? null }),

  listDrafts: () => invoke<DraftCard[]>('list_drafts'),

  previewMaterialMap: (payload: { text: string; source: string }) =>
    invoke<MaterialMapResult>('preview_material_map', {
      text: payload.text,
      source: payload.source,
    }),

  ingestText: (payload: {
    text: string;
    source: string;
    targetDeckId: string;
    profile?: string;
    maxCards?: number;
    focusNodes?: string[];
    unfamiliarBasics?: string[];
  }) =>
    invoke<CurateLoopResult>('ingest_text', {
      text: payload.text,
      source: payload.source,
      targetDeckId: payload.targetDeckId,
      profile: payload.profile ?? null,
      maxCards: payload.maxCards ?? 6,
      focusNodes: payload.focusNodes ?? null,
      unfamiliarBasics: payload.unfamiliarBasics ?? null,
    }),

  pickAndIngestPdf: async (targetDeckId: string, maxCards = 6, profile?: string) => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    });
    if (!selected || typeof selected !== 'string') return null;
    return invoke<{ extractedChars: number; result: CurateLoopResult }>('ingest_pdf_path', {
      path: selected,
      targetDeckId,
      profile: profile ?? null,
      maxCards,
    });
  },

  pickLecture: async () => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: '讲义', extensions: [...LECTURE_TYPES, ...OLD_LECTURE_TYPES] }],
    });
    return typeof selected === 'string' ? ipc.importLecture(selected) : null;
  },

  importLecture: (path: string) => invoke<Lecture>('import_lecture', { path }),

  listLectures: () => invoke<Lecture[]>('list_lectures'),

  readLecture: (file: string) => invoke<ArrayBuffer>('read_lecture', { file }),

  readPageText: (file: string, page: number) => invoke<TextRun[] | null>('read_page_text', { file, page }),

  savePageText: (file: string, page: number, text: TextRun[]) => invoke<void>('save_page_text', { file, page, text }),

  /** Null where the system has no recogniser of its own. */
  recognizePicture: async (image: Blob, width: number, height: number) =>
    invoke<VisionLine[] | null>('recognize_picture', new Uint8Array(await image.arrayBuffer()), {
      headers: { width: String(width), height: String(height) },
    }),

  draftLectureQuestion: (quote: string, context: string) =>
    invoke<QuestionDraft>('draft_lecture_question', { quote, context }),

  planDrill: (file: string, page: number, lines: string[], others: string[]) =>
    invoke<DrillPlan>('plan_drill', { file, page, lines, others }),

  /** `shown` is the sentence with ____ for the hidden part, or the question. */
  judgeDrill: (task: { shown: string; hidden: string }, source: string, said: string) =>
    invoke<DrillVerdict>('judge_drill', { task, source, said }),

  addLectureCard: (mark: LectureMark, draft?: QuestionDraft) =>
    invoke<CardWithState>('add_lecture_card', { mark, draft: draft ?? null }),

  addLecturePicture: (
    mark: LectureMark,
    imageFile: string,
    imageSize: [number, number],
    masks: OcclusionMask[]
  ) => invoke<CardWithState[]>('add_lecture_picture', { mark, imageFile, imageSize, masks }),

  storeImageBytes: async (file: Blob) => {
    const buf = await file.arrayBuffer();
    return invoke<StoredMediaRef>('store_image_bytes', {
      bytes: Array.from(new Uint8Array(buf)),
    });
  },

  pickAndStoreImage: async () => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: '图片与截图', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
    });
    if (!selected || typeof selected !== 'string') return null;
    return invoke<StoredMediaRef>('store_image_path', { path: selected });
  },

  addOcclusionCards: (payload: {
    deckId: string;
    deckTitle?: string;
    imageFile: string;
    imageSize: [number, number];
    promptPrefix: string;
    source?: string;
    masks: OcclusionMask[];
  }) =>
    invoke<CardWithState[]>('add_occlusion_cards', {
      deckId: payload.deckId,
      deckTitle: payload.deckTitle ?? null,
      imageFile: payload.imageFile,
      imageSize: payload.imageSize,
      promptPrefix: payload.promptPrefix,
      source: payload.source ?? null,
      masks: payload.masks,
    }),

  splitCard: (cardId: string, children: SplitCardInput[]) =>
    invoke<SplitCardResult>('split_card', { cardId, children }),

  pickAnkiCollection: async () => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: 'Anki 数据库', extensions: ['anki2'] }],
    });
    return typeof selected === 'string' ? selected : null;
  },

  acceptDraft: (
    draftId: string,
    override?: {
      deckId?: string;
      question?: string;
      answer?: string;
      hint?: string;
      rawCloze?: string;
    }
  ) =>
    invoke<CardWithState>('accept_draft', {
      draftId,
      deckId: override?.deckId ?? null,
      question: override?.question ?? null,
      answer: override?.answer ?? null,
      hint: override?.hint ?? null,
      rawCloze: override?.rawCloze ?? null,
    }),

  discardDraft: (draftId: string) => invoke<void>('discard_draft', { draftId }),

  tutorCard: (
    cardId: string,
    messages: TutorMessage[],
    mode: 'explain' | 'rephrase' | 'rewrite' | 'chat',
    personalAnchor?: string
  ) =>
    invoke<TutorResponse>('tutor_card', {
      cardId,
      messages,
      mode,
      personalAnchor: personalAnchor?.trim() ? personalAnchor.trim() : null,
    }),

  getSettings: () => invoke<PublicSettings>('get_settings'),

  saveSettings: (patch: SettingsPatch) => invoke<PublicSettings>('save_settings', { patch }),

  testKimi: (patch?: SettingsPatch) => invoke<KimiTestResult>('test_kimi', { patch: patch ?? null }),

  optimizeFsrs: (collectionPath?: string) =>
    invoke<FsrsOptimizationReport>('optimize_fsrs', { collectionPath: collectionPath ?? null }),

  resetFsrsParameters: () => invoke<PublicSettings>('reset_fsrs_parameters'),

  syncNow: () => invoke<SyncReport>('sync_now'),

  openDecksFolder: () => invoke<void>('open_decks_folder'),

  openPluginsFolder: () => invoke<void>('open_plugins_folder'),

  getStudyStats: (refreshAnkiHistory = false) =>
    invoke<StudyStatsPayload>('get_study_stats', { refreshAnkiHistory }),

  listPlugins: () => invoke<PluginSummary[]>('list_plugins'),

  setPluginEnabled: (pluginId: string, enabled: boolean) =>
    invoke<PluginSummary[]>('set_plugin_enabled', { pluginId, enabled }),

  ankiConnectStatus: () => invoke<AnkiConnectStatus>('anki_connect_status'),

  storeMediaBytes: async (file: Blob) => {
    const buf = await file.arrayBuffer();
    return invoke<StoredMediaRef>('store_media_bytes', {
      bytes: Array.from(new Uint8Array(buf)),
    });
  },

  pickAndStoreAudio: async () => {
    const selected = await openDialog({
      multiple: false,
      filters: [{ name: '音频文件', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }],
    });
    if (!selected || typeof selected !== 'string') return null;
    return invoke<StoredMediaRef>('store_media_path', { path: selected });
  },
};
