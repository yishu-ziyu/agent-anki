export type CardKind = 'qa' | 'cloze';

/** A sentence split around the part the user covered. */
export interface CoveredSentence {
  before: string;
  target: string;
  after: string;
}

export interface CardCritique {
  hasIssue: boolean;
  comment: string;
  question: string;
  answer: string;
}
export type ReviewRating = 'again' | 'hard' | 'good' | 'easy';

export interface OcclusionMask {
  id: string;
  rect: [number, number, number, number];
  label?: string | null;
}

export interface ImageOcclusionMeta {
  image: string;
  size: [number, number];
  target: string;
  mode: string;
  masks: OcclusionMask[];
}

export interface CardMeta {
  v: number;
  profile?: string | null;
  supersededBy?: string[];
  derivedFrom?: string | null;
  io?: ImageOcclusionMeta | null;
  stampedAt?: string | null;
  volatile?: boolean;
  lecture?: string;
  page?: number;
  quote?: string;
  blank?: string;
  nth?: number;
  region?: Region;
}

/** x, y, width, height in PDF points. */
export type Region = [number, number, number, number];

export interface Lecture {
  file: string;
  title: string;
  deckId: string;
  openedAt: number;
}

export interface LectureJump {
  file: string;
  page: number;
  cardId?: string;
  quote?: string;
  /** Monotonic counter so jumping to the same page twice still scrolls and focuses. */
  nonce: number;
}

export interface LectureMark {
  lecture: string;
  page: number;
  quote: string;
  blank?: string;
  /** Which one, when the hidden words come more than once in the sentence. */
  nth?: number;
  region?: Region;
}

export interface QuestionDraft {
  question: string;
  answer: string;
}

export interface DeckCard {
  id: string;
  deckId: string;
  deckName: string;
  filePath: string;
  lineStart: number;
  kind: CardKind;
  question: string;
  answer: string;
  rawCloze?: string | null;
  hint?: string | null;
  source?: string | null;
  depends: string[];
  ankiCid?: number | null;
  meta?: CardMeta | null;
}

export interface ParseWarning {
  filePath: string;
  line: number;
  message: string;
}

export interface CardScheduleState {
  cardId: string;
  due: string;
  stability: number;
  difficulty: number;
  scheduledDays: number;
  reps: number;
  lapses: number;
  state: number;
  lastReview: string | null;
  ankiCid?: number | null;
}

export interface MistakeNote {
  id: number;
  cardId: string;
  note: string;
  createdAt: string;
}

export interface CardWithState extends DeckCard {
  fsrs: CardScheduleState;
  isDue: boolean;
  isLeech: boolean;
  lockedBy: string[];
  mistakeNotes: MistakeNote[];
  intervalPreview: {
    again: string;
    hard: string;
    good: string;
    easy: string;
  };
}

export interface DeckSummary {
  deckId: string;
  deckName: string;
  filePath: string;
  total: number;
  due: number;
  newCount: number;
  leechCount: number;
  lockedCount: number;
}

export type LintSeverity = 'error' | 'warning';

export interface LintIssue {
  code: string;
  field: string;
  severity: LintSeverity;
  message: string;
}

export interface DraftCard {
  id: string;
  deckId: string;
  kind: CardKind;
  rawCloze?: string | null;
  question: string;
  answer: string;
  hint: string;
  source: string;
  duplicateOfId: string | null;
  duplicateReason: string | null;
  status: string;
  createdAt: string;
  runId: string;
  profile: string;
  rationale: string;
  lintNotes: LintIssue[];
  dependsOnDrafts: string[];
  stampedAt?: string | null;
  volatile?: boolean;
}

export interface MaterialNode {
  id: string;
  title: string;
  kind: 'mechanism' | 'fact' | 'sequence' | string;
  summary: string;
  recommended: boolean;
}

export interface MaterialMapResult {
  bigPicture: string;
  basics: string[];
  nodes: MaterialNode[];
}

export interface AgentStepTrace {
  round: number;
  action: string;
  summary: string;
}

export interface CurateLoopResult {
  runId: string;
  profile: string;
  callsUsed: number;
  neighborsChecked: number;
  repairedCount: number;
  drafts: DraftCard[];
  trace: AgentStepTrace[];
}

export interface StoredMediaRef {
  fileName: string;
  uri: string;
  sha256: string;
  mime: string;
  width: number;
  height: number;
  byteLen: number;
}

export interface FsrsOptimizationReport {
  parameters: number[];
  modelVersion: string;
  ankiReviewsUsed: number;
  localReviewsUsed: number;
  trainingItems: number;
  uniqueCards: number;
  defaultLogLoss: number;
  optimizedLogLoss: number;
  defaultRmseBins: number;
  optimizedRmseBins: number;
  holdoutDefaultLogLoss?: number | null;
  holdoutOptimizedLogLoss?: number | null;
  trainedAt: string;
  durationMs: number;
}

export interface SyncReport {
  pushedEvents: number;
  pushedUndos: number;
  pulledChanges: number;
  pushedDecks: number;
  pulledDecks: number;
  conflictFiles: string[];
  replayedCards: number;
  nextSeq: number;
  syncedAt: string;
}

export interface PublicSettings {
  kimiBaseUrl: string;
  kimiModel: string;
  passFailMode: boolean;
  serifQuestions: boolean;
  leechThreshold: number;
  ankiCollectionPath: string;
  kimiApiKeyMasked: string;
  hasKimiKey: boolean;
  keyStorage: string;
  desiredRetention: number;
  enableFuzz: boolean;
  hasCustomFsrs: boolean;
  fsrsReport: FsrsOptimizationReport | null;
  syncServerUrl: string;
  syncTokenMasked: string;
  hasSyncToken: boolean;
  lastSyncAt: string | null;
  lastSyncSeq: number;
  deviceId: string;
  ankiConnectEnabled: boolean;
  ankiConnectPort: number;
  hasAnkiConnectKey: boolean;
  ankiConnectKeyMasked: string;
  ankiConnectOrigins: string;
}

export interface SettingsPatch {
  kimiApiKey?: string;
  kimiBaseUrl?: string;
  kimiModel?: string;
  passFailMode?: boolean;
  serifQuestions?: boolean;
  leechThreshold?: number;
  ankiCollectionPath?: string;
  desiredRetention?: number;
  enableFuzz?: boolean;
  syncServerUrl?: string;
  syncToken?: string;
  ankiConnectEnabled?: boolean;
  ankiConnectPort?: number;
  ankiConnectApiKey?: string;
  ankiConnectOrigins?: string;
}

export interface TutorMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface SplitCardInput {
  question: string;
  answer: string;
  hint?: string | null;
  rationale?: string | null;
}

export interface SplitCardResult {
  retiredCardId: string;
  createdCards: CardWithState[];
}

export interface CardRewriteSuggestion {
  targetCardId: string;
  diagnosis?: string | null;
  question?: string | null;
  answer?: string | null;
  hint?: string | null;
  mistakeSummary?: string | null;
  splitCards: SplitCardInput[];
  lintNotes: LintIssue[];
}

export interface TutorResponse {
  targetCardId: string;
  reply: string;
  suggestion?: CardRewriteSuggestion | null;
  mistakeLogged?: string | null;
  callsUsed: number;
}

export interface AnkiImportResult {
  imported: number;
  skippedDuplicates: number;
  decksCreated: string[];
  mediaCopied: number;
  fsrsPreserved: number;
  sourcePath: string;
}

export interface WorkspaceOverview {
  decks: DeckSummary[];
  totalCards: number;
  totalDue: number;
  totalLeeches: number;
  pendingDrafts: number;
  reviewedToday: number;
  retentionRate: number | null;
  warnings: ParseWarning[];
  decksDir: string;
  hasKimiKey: boolean;
  detectedAnkiPath: string | null;
  pendingSyncEvents: number;
}

export interface RawDeckPayload {
  filePath: string;
  content: string;
  contentHash: string;
}

export interface SaveRawResult {
  cardsCount: number;
  contentHash: string;
  warnings: ParseWarning[];
}

export interface UndoResult {
  cardId: string;
  card: CardWithState | null;
}

export interface KimiTestResult {
  ok: boolean;
  models: string[];
  message: string;
}

export interface SearchHit {
  cardId: string;
  deckId: string;
  deckName: string;
  question: string;
  answerSnippet: string;
}

export interface HeatmapDay {
  date: string;
  count: number;
  timeMs: number;
  level: number;
}

export interface FutureDueBucket {
  dayOffset: number;
  date: string;
  count: number;
  cumulative: number;
}

export interface FutureDueStats {
  backlogCount: number;
  dueNowCount: number;
  newCount: number;
  learningCount: number;
  lockedCount: number;
  buckets: FutureDueBucket[];
}

export interface RetentionWindow {
  youngPass: number;
  youngTotal: number;
  youngRate: number | null;
  maturePass: number;
  matureTotal: number;
  matureRate: number | null;
  totalPass: number;
  totalCount: number;
  totalRate: number | null;
}

export interface TrueRetentionStats {
  last7d: RetentionWindow;
  last30d: RetentionWindow;
  allTime: RetentionWindow;
}

export interface HourlyBucket {
  hour: number;
  count: number;
  passRate: number | null;
}

export interface HistogramBin {
  label: string;
  count: number;
}

export interface CardMaturityStats {
  totalActive: number;
  newCount: number;
  learningCount: number;
  youngCount: number;
  matureCount: number;
  avgIntervalDays: number;
}

export interface AnswerButtonStats {
  again: number;
  hard: number;
  good: number;
  easy: number;
}

export interface FsrsDistributionStats {
  desiredRetention: number;
  trackedCards: number;
  avgStabilityS90: number | null;
  avgDifficulty: number | null;
  avgRetrievability: number | null;
  stabilityBins: HistogramBin[];
  difficultyBins: HistogramBin[];
  retrievabilityBins: HistogramBin[];
}

export interface StudyStatsPayload {
  asOf: string;
  rolloverHour: number;
  todayReviews: number;
  todayTimeMs: number;
  totalReviews: number;
  totalStudyHours: number;
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  avgReviewsPerActiveDay: number;
  ankiHistoryCount: number;
  localEventsCount: number;
  heatmap: HeatmapDay[];
  futureDue: FutureDueStats;
  cardMaturity: CardMaturityStats;
  trueRetention: TrueRetentionStats;
  answerButtons: AnswerButtonStats;
  hourly: HourlyBucket[];
  fsrsDist: FsrsDistributionStats;
}

export interface PluginProfileSummary {
  id: string;
  label: string;
  base: string;
  deckPrefixes: string[];
}

export interface PluginSummary {
  id: string;
  name: string;
  description: string;
  sha256: string;
  enabled: boolean;
  needsReapproval: boolean;
  profiles: PluginProfileSummary[];
}

export interface AnkiConnectStatus {
  enabled: boolean;
  running: boolean;
  bindAddr: string | null;
  lastError: string | null;
}

/** What the AI picked on one lecture page for the three weights of practice. */
export interface DrillPlan {
  /** 讲解, or why the page has nothing to ask: 出题, 安排, 表格. */
  kind: string;
  /** `keep` is the opening that stays readable while the rest of the sentence is hidden. */
  points: { line: number; words: string[]; keep: string }[];
  questions: { ask: string; answer: string; lines: number[] }[];
}

export interface DrillVerdict {
  right: boolean;
  why: string;
}
