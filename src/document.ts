import type {
  CompletionResult,
  DocumentAnalysisOptions,
  DocumentAnalysisRequest,
  DocumentIdentity,
  HoverResult,
  LanguageServiceResult,
  MetadataResult,
  NavigationResult,
  OpenDocumentParams,
  Position,
  PreviousAnalysisState,
  Range,
  ResultProvenance,
  TextDocumentContentChange,
  TokensResult,
  SchemaResult,
} from './protocol';
import {
  assertValidDocumentAnalysisRequest,
  assertValidDocumentIdentity,
  assertValidRange,
  CancellationToken,
  createSchemaResult,
  createTokensResult,
  DocumentProtocolError as ProtocolError,
  throwIfCancellationRequested,
  type ResultIdentity,
} from './protocol';
import type { Diagnostic } from 'vscode-languageserver-types';
import { RelGeoLanguageService } from './service';

export interface DocumentSnapshot extends OpenDocumentParams {}

export interface DocumentChangeResult {
  snapshot: DocumentSnapshot;
  changedRange: Range | null;
}

export interface PublishedDiagnostics extends ResultIdentity {
  diagnostics: Diagnostic[];
}

export interface DocumentAnalysisResponse {
  result: Extract<LanguageServiceResult, { resultKind: 'analysis' }>;
  publication: PublishedDiagnostics;
  /** Monotonic per-manager response order; cached retries reuse the same value. */
  responseSequence: number;
}

interface ManagedDocument extends DocumentSnapshot {
  previousCode?: string;
  lastAnalysis?: DocumentAnalysisResponse;
  lastRequestId?: string;
  publishedDiagnostics?: PublishedDiagnostics;
}

function cloneProvenance(provenance: ResultProvenance[] | undefined): ResultProvenance[] | undefined {
  return provenance?.map((entry) => ({ ...entry }));
}

function cloneSnapshot(document: ManagedDocument): DocumentSnapshot {
  return {
    documentId: document.documentId,
    version: document.version,
    code: document.code,
    ...(document.specVersion === undefined ? {} : { specVersion: document.specVersion }),
    ...(document.sourceRevision === undefined ? {} : { sourceRevision: document.sourceRevision }),
    ...(document.provenance === undefined ? {} : { provenance: cloneProvenance(document.provenance) }),
  };
}

function linesFor(code: string): string[] {
  return code.split('\n');
}

function offsetAt(code: string, position: Position, documentId?: string): number {
  const lines = linesFor(code);
  if (position.line >= lines.length || position.character > lines[position.line].length) {
    throw new ProtocolError(
      'INVALID_CHANGE_RANGE',
      `Position ${position.line}:${position.character} is outside the document.`,
      documentId,
    );
  }
  let offset = 0;
  for (let line = 0; line < position.line; line += 1) offset += lines[line].length + 1;
  return offset + position.character;
}

function positionAt(code: string, offset: number): Position {
  const boundedOffset = Math.max(0, Math.min(offset, code.length));
  const before = code.slice(0, boundedOffset);
  const line = before.split('\n').length - 1;
  return { line, character: boundedOffset - (before.lastIndexOf('\n') + 1) };
}

function changedRange(previousCode: string, code: string): Range | null {
  if (previousCode === code) return null;
  let start = 0;
  while (start < previousCode.length && start < code.length && previousCode[start] === code[start]) start += 1;
  let previousEnd = previousCode.length;
  let currentEnd = code.length;
  while (previousEnd > start && currentEnd > start
    && previousCode[previousEnd - 1] === code[currentEnd - 1]) {
    previousEnd -= 1;
    currentEnd -= 1;
  }
  return { start: positionAt(code, start), end: positionAt(code, currentEnd) };
}

function applyChange(
  code: string,
  change: TextDocumentContentChange,
  documentId: string,
): string {
  if (typeof change.text !== 'string') {
    throw new ProtocolError('INVALID_REQUEST', 'change.text must be a string.', documentId);
  }
  if (change.range === undefined) {
    if (change.rangeLength !== undefined) {
      throw new ProtocolError('INVALID_CHANGE_RANGE', 'rangeLength requires range.', documentId);
    }
    return change.text;
  }
  assertValidRange(change.range);
  const start = offsetAt(code, change.range.start, documentId);
  const end = offsetAt(code, change.range.end, documentId);
  if (change.rangeLength !== undefined && change.rangeLength !== end - start) {
    throw new ProtocolError(
      'INVALID_CHANGE_RANGE',
      `rangeLength ${change.rangeLength} does not match the UTF-16 span ${end - start}.`,
      documentId,
    );
  }
  return `${code.slice(0, start)}${change.text}${code.slice(end)}`;
}

function requestFor(
  document: ManagedDocument,
  options: DocumentAnalysisOptions,
  previousAnalysis?: PreviousAnalysisState,
): DocumentAnalysisRequest {
  const request: DocumentAnalysisRequest = {
    documentId: document.documentId,
    version: document.version,
    requestId: options.requestId,
    code: document.code,
    ...(document.specVersion === undefined ? {} : { specVersion: document.specVersion }),
    ...(options.sourceRevision ?? document.sourceRevision) === undefined
      ? {}
      : { sourceRevision: options.sourceRevision ?? document.sourceRevision },
    ...(options.provenance ?? document.provenance) === undefined
      ? {}
      : { provenance: cloneProvenance(options.provenance ?? document.provenance) },
    ...(options.validationTarget === undefined ? {} : { validationTarget: options.validationTarget }),
    ...(previousAnalysis === undefined ? {} : { previousAnalysis }),
    ...(document.previousCode === undefined ? {} : { previousCode: document.previousCode }),
  };
  assertValidDocumentAnalysisRequest(request);
  return request;
}

export class LanguageServiceDocumentManager {
  private readonly documents = new Map<string, ManagedDocument>();
  private responseSequence = 0;

  constructor(private readonly service = new RelGeoLanguageService()) {}

  createDocument(params: OpenDocumentParams): DocumentSnapshot {
    return this.openDocument(params);
  }

  openDocument(params: OpenDocumentParams): DocumentSnapshot {
    assertValidDocumentAnalysisRequest({ ...params, requestId: 'open' });
    if (this.documents.has(params.documentId)) {
      throw new ProtocolError('DOCUMENT_ALREADY_OPEN', `Document ${params.documentId} is already open.`, params.documentId);
    }
    const document: ManagedDocument = {
      documentId: params.documentId,
      version: params.version,
      code: params.code,
      ...(params.specVersion === undefined ? {} : { specVersion: params.specVersion }),
      ...(params.sourceRevision === undefined ? {} : { sourceRevision: params.sourceRevision }),
      ...(params.provenance === undefined ? {} : { provenance: cloneProvenance(params.provenance) }),
    };
    this.documents.set(document.documentId, document);
    return cloneSnapshot(document);
  }

  changeDocument(params: { documentId: string; version: number; changes: TextDocumentContentChange[]; sourceRevision?: string; provenance?: ResultProvenance[] }): DocumentChangeResult {
    assertValidDocumentAnalysisRequest({ ...params, requestId: 'change', code: '' });
    const document = this.requireDocument(params.documentId);
    const expectedVersion = document.version + 1;
    if (params.version !== expectedVersion) {
      throw new ProtocolError(
        'VERSION_OUT_OF_ORDER',
        `Expected document version ${expectedVersion}, received ${params.version}.`,
        params.documentId,
        expectedVersion,
        params.version,
      );
    }
    if (!Array.isArray(params.changes) || params.changes.length === 0) {
      throw new ProtocolError('INVALID_REQUEST', 'changes must contain at least one change.', params.documentId);
    }
    const hasFullChange = params.changes.some((change) => change.range === undefined);
    if (hasFullChange && (params.changes.length !== 1 || params.changes[0].range !== undefined)) {
      throw new ProtocolError('INVALID_CHANGE_RANGE', 'A full-document change must be the only change.', params.documentId);
    }
    const previousCode = document.code;
    let code = previousCode;
    for (const change of params.changes) code = applyChange(code, change, params.documentId);
    document.previousCode = previousCode;
    document.code = code;
    document.version = params.version;
    if (params.sourceRevision !== undefined) document.sourceRevision = params.sourceRevision;
    if (params.provenance !== undefined) document.provenance = cloneProvenance(params.provenance);
    document.lastAnalysis = undefined;
    document.lastRequestId = undefined;
    document.publishedDiagnostics = undefined;
    return { snapshot: cloneSnapshot(document), changedRange: changedRange(previousCode, code) };
  }

  closeDocument(params: DocumentIdentity): void {
    assertValidDocumentIdentity(params);
    const document = this.requireDocument(params.documentId);
    if (params.version !== document.version) {
      throw new ProtocolError(
        'VERSION_OUT_OF_ORDER',
        `Cannot close version ${params.version}; current version is ${document.version}.`,
        params.documentId,
        document.version,
        params.version,
      );
    }
    this.documents.delete(params.documentId);
  }

  getDocument(documentId: string): DocumentSnapshot {
    return cloneSnapshot(this.requireDocument(documentId));
  }

  analyze(options: DocumentAnalysisOptions & { documentId: string }): DocumentAnalysisResponse {
    const document = this.requireDocument(options.documentId);
    if (typeof options.requestId !== 'string' || options.requestId.trim().length === 0) {
      throw new ProtocolError('INVALID_REQUEST', 'requestId must be a non-empty string.', options.documentId);
    }
    throwIfCancellationRequested(options.token);
    if (document.lastRequestId === options.requestId) {
      if (document.lastAnalysis) return document.lastAnalysis;
      throw new ProtocolError('REQUEST_ID_REUSED', `Request ${options.requestId} has already been consumed.`, options.documentId);
    }

    const previousAnalysis = options.previousAnalysis ?? (
      document.lastAnalysis?.result
        ? {
          documentId: document.lastAnalysis.result.documentId,
          version: document.lastAnalysis.result.version,
          readiness: document.lastAnalysis.result.readiness,
          recoveryState: document.lastAnalysis.result.recoveryState,
        }
        : undefined
    );
    const request = requestFor(document, options, previousAnalysis);
    const result = this.service.analyzeDocument(request);
    throwIfCancellationRequested(options.token);
    const current = this.requireDocument(options.documentId);
    if (current.version !== result.version) {
      throw new ProtocolError('STALE_RESULT', 'Analysis completed for a stale document version.', options.documentId, current.version, result.version);
    }
    const publication = this.publishDiagnostics(result);
    const response: DocumentAnalysisResponse = {
      result,
      publication,
      responseSequence: ++this.responseSequence,
    };
    document.lastRequestId = options.requestId;
    document.lastAnalysis = response;
    return response;
  }

  publishDiagnostics(result: Pick<Extract<LanguageServiceResult, { diagnostics: Diagnostic[] }>, keyof ResultIdentity | 'diagnostics'>): PublishedDiagnostics {
    const document = this.requireDocument(result.documentId);
    if (result.version !== document.version) {
      throw new ProtocolError('STALE_RESULT', 'Diagnostics publication belongs to a stale document version.', result.documentId, document.version, result.version);
    }
    const publication: PublishedDiagnostics = {
      protocolVersion: result.protocolVersion,
      specVersion: result.specVersion,
      documentId: result.documentId,
      version: result.version,
      requestId: result.requestId,
      positionEncoding: result.positionEncoding,
      ...(result.sourceRevision === undefined ? {} : { sourceRevision: result.sourceRevision }),
      ...(result.provenance === undefined ? {} : { provenance: cloneProvenance(result.provenance) }),
      diagnostics: result.diagnostics.map((diagnostic) => ({ ...diagnostic })),
    };
    document.publishedDiagnostics = publication;
    return publication;
  }

  getPublishedDiagnostics(documentId: string): PublishedDiagnostics | undefined {
    const publication = this.requireDocument(documentId).publishedDiagnostics;
    if (!publication) return undefined;
    return { ...publication, diagnostics: publication.diagnostics.map((diagnostic) => ({ ...diagnostic })) };
  }

  complete(documentId: string, position: Position, options: DocumentAnalysisOptions): CompletionResult {
    const document = this.requireDocument(documentId);
    throwIfCancellationRequested(options.token);
    const result = this.service.analyzeCompletion(requestFor(document, options), position);
    throwIfCancellationRequested(options.token);
    return result;
  }

  hover(documentId: string, position: Position, options: DocumentAnalysisOptions): HoverResult {
    const document = this.requireDocument(documentId);
    throwIfCancellationRequested(options.token);
    const result = this.service.analyzeHover(requestFor(document, options), position);
    throwIfCancellationRequested(options.token);
    return result;
  }

  metadata(documentId: string, options: DocumentAnalysisOptions): MetadataResult {
    const document = this.requireDocument(documentId);
    throwIfCancellationRequested(options.token);
    const result = this.service.analyzeMetadata(requestFor(document, options));
    throwIfCancellationRequested(options.token);
    return result;
  }

  navigation(documentId: string, position: Position, options: DocumentAnalysisOptions): NavigationResult {
    const document = this.requireDocument(documentId);
    throwIfCancellationRequested(options.token);
    const result = this.service.analyzeNavigation(requestFor(document, options), position);
    throwIfCancellationRequested(options.token);
    return result;
  }

  semanticTokens(documentId: string, options: DocumentAnalysisOptions): TokensResult {
    const document = this.requireDocument(documentId);
    throwIfCancellationRequested(options.token);
    const result = createTokensResult(requestFor(document, options), this.service.getSemanticTokens(document.code));
    throwIfCancellationRequested(options.token);
    return result;
  }

  schema(documentId: string, options: DocumentAnalysisOptions): SchemaResult {
    throwIfCancellationRequested(options.token);
    const document = this.requireDocument(documentId);
    const result = createSchemaResult(requestFor(document, options), this.service.getSchema());
    throwIfCancellationRequested(options.token);
    return result;
  }

  private requireDocument(documentId: string): ManagedDocument {
    if (typeof documentId !== 'string' || documentId.trim().length === 0) {
      throw new ProtocolError('INVALID_REQUEST', 'documentId must be a non-empty string.');
    }
    const document = this.documents.get(documentId);
    if (!document) throw new ProtocolError('DOCUMENT_NOT_OPEN', `Document ${documentId} is not open.`, documentId);
    return document;
  }
}
