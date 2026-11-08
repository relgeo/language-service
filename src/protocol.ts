import type {
  CompletionItem,
  Diagnostic,
  Hover,
} from 'vscode-languageserver-types';
import type { RelGeoSemanticLine } from './tokens';
import type { AnalysisWorkPlan } from './analysis';

/** Version of the language-service wire vocabulary. */
export const LANGUAGE_SERVICE_PROTOCOL_VERSION = '0.2' as const;
export const LANGUAGE_SERVICE_SPEC_VERSION = '0.5' as const;
export const POSITION_ENCODING = 'utf-16' as const;

export type RequestId = string;
export type ResultKind =
  | 'schema'
  | 'tokens'
  | 'diagnostics'
  | 'validation'
  | 'completion'
  | 'hover'
  | 'metadata'
  | 'navigation'
  | 'analysis';

/** Readiness is monotonic: a result must not claim a stronger state than it proves. */
export type ValidationReadiness =
  | 'invalid'
  | 'partial'
  | 'structurally-valid'
  | 'semantically-valid'
  | 'resolve-ready';

/** Requested validation boundary; structural remains the backwards-compatible default. */
export type ValidationTarget = 'structural' | 'semantic' | 'resolve-ready';

/** Recovery describes the current source sequence, not the host preview UI. */
export type RecoveryState = 'invalid' | 'partial' | 'recovered' | 'stable';
export type ResultDisposition = 'current' | 'stale';

/** Cooperative cancellation boundary for synchronous and host-driven adapters. */
export interface CancellationToken {
  readonly isCancellationRequested: boolean;
}

export class CancellationError extends Error {
  readonly code = 'REQUEST_CANCELLED' as const;

  constructor() {
    super('Language-service request was cancelled.');
    this.name = 'CancellationError';
  }
}

export function throwIfCancellationRequested(token?: CancellationToken): void {
  if (token?.isCancellationRequested) throw new CancellationError();
}

/** A reusable token source for worker, editor, and test adapters. */
export class CancellationTokenSource {
  private cancelled = false;
  readonly token: CancellationToken;

  constructor() {
    const source = this;
    this.token = {
      get isCancellationRequested() {
        return source.cancelled;
      },
    };
  }

  cancel(): void {
    this.cancelled = true;
  }

  get isCancellationRequested(): boolean {
    return this.cancelled;
  }
}

export interface Position {
  /** Zero-based line number. */
  line: number;
  /** Zero-based UTF-16 code-unit offset within the line. */
  character: number;
}

export interface Range {
  /** Ranges are half-open: start is included and end is excluded. */
  start: Position;
  end: Position;
}

export interface DocumentIdentity {
  /** Host-assigned identity; source text is not an identity. */
  documentId: string;
  /** Monotonic host document version for this document identity. */
  version: number;
}

export interface ResultProvenance {
  /** `spec` is normative; other sources explain the projection or computation. */
  source: 'spec' | 'core' | 'language-service' | 'document' | 'derived' | 'host';
  specVersion: string;
  /** Source/package revision, commit, or content digest when known. */
  revision?: string;
  sourceUrl?: string;
}

/**
 * Diagnostic projection used by editor adapters. The vscode diagnostic shape
 * remains available, while core phase/path/origin data stays lossless at the
 * language-service boundary.
 */
export interface LanguageServiceDiagnostic extends Diagnostic {
  code: string;
  phase: 'parse' | 'validate' | 'resolve' | 'runtime' | 'constraint';
  path?: string;
  objectId?: string;
  dependencyChain?: string[];
  origin?: string;
  expected?: unknown;
  actual?: unknown;
  provenance: ResultProvenance[];
}

export interface PreviousAnalysisState extends DocumentIdentity {
  readiness: ValidationReadiness;
  recoveryState: RecoveryState;
}

export interface DocumentAnalysisRequest extends DocumentIdentity {
  /** Stable caller-generated identity; it is not a timestamp. */
  requestId: RequestId;
  code: string;
  /** Defaults to the active compatibility line when omitted. */
  specVersion?: string;
  /** Optional source/content revision supplied by the host. */
  sourceRevision?: string;
  provenance?: ResultProvenance[];
  /** Optional core-backed validation target; omitted means structural only. */
  validationTarget?: ValidationTarget;
  /** Previous same-document state lets the stateless service label recovery. */
  previousAnalysis?: PreviousAnalysisState;
  /** Previous source is optional and only used for measured work planning. */
  previousCode?: string;
}

export type DocumentProtocolErrorCode =
  | 'INVALID_REQUEST'
  | 'DOCUMENT_NOT_OPEN'
  | 'DOCUMENT_ALREADY_OPEN'
  | 'VERSION_OUT_OF_ORDER'
  | 'INVALID_CHANGE_RANGE'
  | 'REQUEST_ID_REUSED'
  | 'STALE_RESULT';

export class DocumentProtocolError extends Error {
  constructor(
    readonly code: DocumentProtocolErrorCode,
    message: string,
    readonly documentId?: string,
    readonly expectedVersion?: number,
    readonly actualVersion?: number,
  ) {
    super(message);
    this.name = 'DocumentProtocolError';
  }
}

export interface OpenDocumentParams extends DocumentIdentity {
  code: string;
  specVersion?: string;
  sourceRevision?: string;
  provenance?: ResultProvenance[];
}

export interface TextDocumentContentChange {
  /** Omitted range means a full-document replacement. */
  range?: Range;
  /** Optional UTF-16 length guard supplied by LSP-like clients. */
  rangeLength?: number;
  text: string;
}

export interface ChangeDocumentParams extends DocumentIdentity {
  changes: TextDocumentContentChange[];
  sourceRevision?: string;
  provenance?: ResultProvenance[];
}

export interface CloseDocumentParams extends DocumentIdentity {}

export interface DocumentAnalysisOptions {
  requestId: RequestId;
  validationTarget?: ValidationTarget;
  sourceRevision?: string;
  provenance?: ResultProvenance[];
  previousAnalysis?: PreviousAnalysisState;
  token?: CancellationToken;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function assertNonEmptyString(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new DocumentProtocolError('INVALID_REQUEST', `${field} must be a non-empty string.`);
  }
}

function assertVersion(value: unknown): asserts value is number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new DocumentProtocolError('INVALID_REQUEST', 'version must be a non-negative integer.');
  }
}

function assertPosition(value: unknown, field: string): asserts value is Position {
  if (!isRecord(value)
    || typeof value.line !== 'number'
    || !Number.isInteger(value.line)
    || value.line < 0
    || typeof value.character !== 'number'
    || !Number.isInteger(value.character)
    || value.character < 0) {
    throw new DocumentProtocolError('INVALID_CHANGE_RANGE', `${field} must be a non-negative UTF-16 position.`);
  }
}

export function assertValidRange(value: unknown, field = 'range'): asserts value is Range {
  if (!isRecord(value)) {
    throw new DocumentProtocolError('INVALID_CHANGE_RANGE', `${field} must be a range.`);
  }
  assertPosition(value.start, `${field}.start`);
  assertPosition(value.end, `${field}.end`);
  if (value.start.line > value.end.line
    || (value.start.line === value.end.line && value.start.character > value.end.character)) {
    throw new DocumentProtocolError('INVALID_CHANGE_RANGE', `${field} start must not be after end.`);
  }
}

export function assertValidPosition(value: unknown, field = 'position'): asserts value is Position {
  if (!isRecord(value)
    || typeof value.line !== 'number'
    || !Number.isInteger(value.line)
    || value.line < 0
    || typeof value.character !== 'number'
    || !Number.isInteger(value.character)
    || value.character < 0) {
    throw new DocumentProtocolError('INVALID_CHANGE_RANGE', `${field} must be a non-negative UTF-16 position.`);
  }
}

export function assertValidDocumentIdentity(value: unknown): asserts value is DocumentIdentity {
  if (!isRecord(value)) {
    throw new DocumentProtocolError('INVALID_REQUEST', 'document identity must be an object.');
  }
  assertNonEmptyString(value.documentId, 'documentId');
  assertVersion(value.version);
}

export function assertValidDocumentAnalysisRequest(value: unknown): asserts value is DocumentAnalysisRequest {
  if (!isRecord(value)) {
    throw new DocumentProtocolError('INVALID_REQUEST', 'analysis request must be an object.');
  }
  assertValidDocumentIdentity(value);
  assertNonEmptyString(value.requestId, 'requestId');
  if (typeof value.code !== 'string') {
    throw new DocumentProtocolError('INVALID_REQUEST', 'code must be a string.', value.documentId, undefined, value.version);
  }
  if (value.specVersion !== undefined) assertNonEmptyString(value.specVersion, 'specVersion');
  if (value.sourceRevision !== undefined && typeof value.sourceRevision !== 'string') {
    throw new DocumentProtocolError('INVALID_REQUEST', 'sourceRevision must be a string.');
  }
  if (value.provenance !== undefined) {
    if (!Array.isArray(value.provenance)) {
      throw new DocumentProtocolError('INVALID_REQUEST', 'provenance must be an array.');
    }
    for (const entry of value.provenance) {
      if (!isRecord(entry) || typeof entry.source !== 'string' || typeof entry.specVersion !== 'string' || entry.specVersion.trim().length === 0) {
        throw new DocumentProtocolError('INVALID_REQUEST', 'each provenance entry needs source and specVersion.');
      }
    }
  }
}

export interface ResultIdentity extends DocumentIdentity {
  protocolVersion: typeof LANGUAGE_SERVICE_PROTOCOL_VERSION;
  specVersion: string;
  requestId: RequestId;
  positionEncoding: typeof POSITION_ENCODING;
  sourceRevision?: string;
  provenance?: ResultProvenance[];
}

export interface LanguageServiceResultBase extends ResultIdentity {
  resultKind: ResultKind;
}

export interface DiagnosticsResult extends LanguageServiceResultBase {
  resultKind: 'diagnostics';
  diagnostics: LanguageServiceDiagnostic[];
}

export interface ValidationResult extends LanguageServiceResultBase {
  resultKind: 'validation';
  readiness: ValidationReadiness;
  recoveryState: RecoveryState;
  diagnostics: LanguageServiceDiagnostic[];
}

export interface CompletionResult extends LanguageServiceResultBase {
  resultKind: 'completion';
  position: Position;
  items: CompletionItem[];
}

export interface HoverResult extends LanguageServiceResultBase {
  resultKind: 'hover';
  position: Position;
  hover: Hover | null;
}

export interface SchemaResult extends LanguageServiceResultBase {
  resultKind: 'schema';
  schema: Record<string, unknown>;
}

export interface TokensResult extends LanguageServiceResultBase {
  resultKind: 'tokens';
  semanticTokens: RelGeoSemanticLine[];
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface MetadataEntry {
  key: string;
  value?: JsonValue;
  range?: Range;
  /** Semantic reference identity, when the entry points at another symbol. */
  targetId?: string;
}

export interface MetadataResult extends LanguageServiceResultBase {
  resultKind: 'metadata';
  entries: MetadataEntry[];
}

export interface NavigationLocation {
  documentId: string;
  range: Range;
  /** Stable semantic identity when the host can render a symbol target. */
  targetId?: string;
  kind?: 'definition' | 'reference' | 'implementation';
}

export interface NavigationResult extends LanguageServiceResultBase {
  resultKind: 'navigation';
  locations: NavigationLocation[];
}

/** Aggregate result used by workers/hosts. */
export interface AnalysisResult extends LanguageServiceResultBase {
  resultKind: 'analysis';
  readiness: ValidationReadiness;
  recoveryState: RecoveryState;
  analysisWork: AnalysisWorkPlan;
  diagnostics: LanguageServiceDiagnostic[];
  semanticTokens: RelGeoSemanticLine[];
}

export type LanguageServiceResult =
  | SchemaResult
  | TokensResult
  | DiagnosticsResult
  | ValidationResult
  | CompletionResult
  | HoverResult
  | MetadataResult
  | NavigationResult
  | AnalysisResult;

/** Backwards-compatible name for the aggregate document result. */
export type DocumentAnalysisResult = AnalysisResult;

export interface CurrentDocumentAnalysisIdentity extends DocumentIdentity {
  requestId: RequestId;
}

export function createResultIdentity<K extends ResultKind>(
  request: DocumentAnalysisRequest,
  resultKind: K,
): ResultIdentity & { resultKind: K } {
  const specVersion = request.specVersion ?? LANGUAGE_SERVICE_SPEC_VERSION;
  return {
    protocolVersion: LANGUAGE_SERVICE_PROTOCOL_VERSION,
    specVersion,
    documentId: request.documentId,
    version: request.version,
    requestId: request.requestId,
    positionEncoding: POSITION_ENCODING,
    resultKind,
    ...(request.sourceRevision === undefined ? {} : { sourceRevision: request.sourceRevision }),
    provenance: request.provenance ?? [{ source: 'language-service', specVersion }],
  };
}

export function createValidationResult(
  request: DocumentAnalysisRequest,
  readiness: ValidationReadiness,
  recoveryState: RecoveryState,
  diagnostics: LanguageServiceDiagnostic[],
): ValidationResult {
  return { ...createResultIdentity(request, 'validation'), readiness, recoveryState, diagnostics };
}

export function createDiagnosticsResult(
  request: DocumentAnalysisRequest,
  diagnostics: LanguageServiceDiagnostic[],
): DiagnosticsResult {
  return { ...createResultIdentity(request, 'diagnostics'), diagnostics };
}

export function createCompletionResult(
  request: DocumentAnalysisRequest,
  position: Position,
  items: CompletionItem[],
): CompletionResult {
  return { ...createResultIdentity(request, 'completion'), position, items };
}

export function createHoverResult(
  request: DocumentAnalysisRequest,
  position: Position,
  hover: Hover | null,
): HoverResult {
  return { ...createResultIdentity(request, 'hover'), position, hover };
}

export function createSchemaResult(
  request: DocumentAnalysisRequest,
  schema: Record<string, unknown>,
): SchemaResult {
  return { ...createResultIdentity(request, 'schema'), schema };
}

export function createTokensResult(
  request: DocumentAnalysisRequest,
  semanticTokens: RelGeoSemanticLine[],
): TokensResult {
  return { ...createResultIdentity(request, 'tokens'), semanticTokens };
}

export function createMetadataResult(
  request: DocumentAnalysisRequest,
  entries: MetadataEntry[],
): MetadataResult {
  return { ...createResultIdentity(request, 'metadata'), entries };
}

export function createNavigationResult(
  request: DocumentAnalysisRequest,
  locations: NavigationLocation[],
): NavigationResult {
  return { ...createResultIdentity(request, 'navigation'), locations };
}

export function createAnalysisResult(
  request: DocumentAnalysisRequest,
  readiness: ValidationReadiness,
  recoveryState: RecoveryState,
  analysisWork: AnalysisWorkPlan,
  diagnostics: LanguageServiceDiagnostic[],
  semanticTokens: RelGeoSemanticLine[],
): AnalysisResult {
  return {
    ...createResultIdentity(request, 'analysis'),
    readiness,
    recoveryState,
    analysisWork,
    diagnostics,
    semanticTokens,
  };
}

export function getRecoveryState(
  request: DocumentAnalysisRequest,
  readiness: ValidationReadiness,
): RecoveryState {
  if (readiness === 'invalid') return 'invalid';
  if (readiness === 'partial') return 'partial';

  const previous = request.previousAnalysis;
  const recoveredFromSameDocument = previous
    && previous.documentId === request.documentId
    && previous.version < request.version
    && (previous.recoveryState === 'invalid' || previous.recoveryState === 'partial');
  return recoveredFromSameDocument ? 'recovered' : 'stable';
}

/** Exact identity match is the host-safe acceptance rule for a response. */
export function isCurrentDocumentAnalysis(
  result: Pick<ResultIdentity, 'documentId' | 'version' | 'requestId'>,
  current: CurrentDocumentAnalysisIdentity,
): boolean {
  return result.documentId === current.documentId
    && result.version === current.version
    && result.requestId === current.requestId;
}

/** Any document/version/request mismatch is stale; hosts must drop the result. */
export function isStaleDocumentAnalysis(
  result: Pick<ResultIdentity, 'documentId' | 'version' | 'requestId'>,
  current: CurrentDocumentAnalysisIdentity,
): boolean {
  return !isCurrentDocumentAnalysis(result, current);
}

export function getDocumentAnalysisDisposition(
  result: Pick<ResultIdentity, 'documentId' | 'version' | 'requestId'>,
  current: CurrentDocumentAnalysisIdentity,
): ResultDisposition {
  return isCurrentDocumentAnalysis(result, current) ? 'current' : 'stale';
}

/** Return a result only when it belongs to the active document request. */
export function acceptCurrentDocumentAnalysis<T extends ResultIdentity>(
  result: T,
  current: CurrentDocumentAnalysisIdentity,
): T | null {
  return getDocumentAnalysisDisposition(result, current) === 'current' ? result : null;
}

/** JSON round-trip boundary used by worker/MCP adapters. */
export function serializeLanguageServiceResult(result: LanguageServiceResult): string {
  return JSON.stringify(result);
}
