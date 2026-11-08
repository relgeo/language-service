import { describe, expect, it } from 'vitest';
import { RelGeoLanguageService } from '../service';
import {
  createMetadataResult,
  createNavigationResult,
  createSchemaResult,
  createTokensResult,
  acceptCurrentDocumentAnalysis,
  getDocumentAnalysisDisposition,
  isCurrentDocumentAnalysis,
  isStaleDocumentAnalysis,
  serializeLanguageServiceResult,
  DocumentProtocolError,
} from '../protocol';

const service = new RelGeoLanguageService();
const request = {
  documentId: 'doc-1',
  version: 7,
  requestId: 'request-7',
  code: 'objects:\n',
  specVersion: '0.5',
  sourceRevision: 'sha256:source-7',
  provenance: [{ source: 'spec' as const, specVersion: '0.5', revision: 'spec-v0.5' }],
};

describe('language-service protocol vocabulary', () => {
  it('uses one serializable identity envelope for every editor result family', () => {
    const results = [
      service.analyzeDiagnostics(request),
      service.analyzeValidation(request),
      service.analyzeCompletion(request, { line: 0, character: 0 }),
      service.analyzeHover(request, { line: 0, character: 0 }),
      service.analyzeMetadata(request),
      createSchemaResult(request, service.getSchema()),
      createTokensResult(request, service.getSemanticTokens(request.code)),
      createMetadataResult(request, [{ key: 'type', value: 'point', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }]),
      createNavigationResult(request, [{
          documentId: 'doc-1',
          range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
          targetId: 'origin',
          kind: 'definition',
        }]),
      service.analyzeDocument(request),
    ];

    for (const result of results) {
      const roundTrip = JSON.parse(serializeLanguageServiceResult(result));
      expect(roundTrip).toMatchObject({
        protocolVersion: '0.2',
        specVersion: '0.5',
        documentId: 'doc-1',
        version: 7,
        requestId: 'request-7',
        positionEncoding: 'utf-16',
        sourceRevision: 'sha256:source-7',
      });
      expect(roundTrip.resultKind).toBeTypeOf('string');
    }
  });

  it('adds producer provenance when a host does not supply provenance', () => {
    const result = service.analyzeValidation({
      ...request,
      provenance: undefined,
    });

    expect(result.provenance).toEqual([
      { source: 'language-service', specVersion: '0.5' },
    ]);
  });

  it('defines zero-based UTF-16 half-open ranges for completion and hover', () => {
    const completion = service.analyzeCompletion(request, { line: 0, character: 4 });
    const hover = service.analyzeHover({ ...request, code: 'objects:\n  origin:\n' }, { line: 1, character: 8 });

    expect(completion.position).toEqual({ line: 0, character: 4 });
    expect(completion.items.every((item) => item.textEdit)).toBe(true);
    expect(hover.position).toEqual({ line: 1, character: 8 });
    expect(hover.hover).toBeNull();
  });

  it('rejects malformed editor positions before producing a result', () => {
    expect(() => service.analyzeCompletion(request, { line: -1, character: 0 }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CHANGE_RANGE' } satisfies Partial<DocumentProtocolError>));
    expect(() => service.analyzeHover(request, { line: 0, character: 1.5 }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_CHANGE_RANGE' } satisfies Partial<DocumentProtocolError>));
  });

  it('produces bounded object metadata with exact ranges and target identity', () => {
    const result = service.analyzeMetadata({
      ...request,
      code: 'objects:\n  "origin-node":\n    type: point\n',
    });

    expect(result).toMatchObject({
      resultKind: 'metadata',
      protocolVersion: '0.2',
      specVersion: '0.5',
      documentId: 'doc-1',
      requestId: 'request-7',
      positionEncoding: 'utf-16',
      provenance: request.provenance,
    });
    expect(result.entries).toEqual([
      {
        key: 'object.origin-node.id',
        value: 'origin-node',
        range: {
          start: { line: 1, character: 2 },
          end: { line: 1, character: 15 },
        },
        targetId: 'origin-node',
      },
      {
        key: 'object.origin-node.type',
        value: 'point',
        range: {
          start: { line: 2, character: 10 },
          end: { line: 2, character: 15 },
        },
        targetId: 'origin-node',
      },
    ]);
  });

  it('projects bounded reference-shaped metadata with exact ranges', () => {
    const result = service.analyzeMetadata({
      ...request,
      code: 'objects:\n  edge:\n    type: line\n    from: origin\n    to: "finish-point" # quoted target\n',
    });

    expect(result.entries.filter((entry) => entry.key.includes('.from') || entry.key.includes('.to'))).toEqual([
      {
        key: 'object.edge.from',
        value: 'origin',
        range: {
          start: { line: 3, character: 10 },
          end: { line: 3, character: 16 },
        },
        targetId: 'origin',
      },
      {
        key: 'object.edge.to',
        value: 'finish-point',
        range: {
          start: { line: 4, character: 8 },
          end: { line: 4, character: 22 },
        },
        targetId: 'finish-point',
      },
    ]);
  });

  it('keeps metadata bounded when source is incomplete', () => {
    const result = service.analyzeMetadata({
      ...request,
      code: 'objects:\n  unfinished:\n    typ: poi',
    });

    expect(result.entries).toEqual([
      expect.objectContaining({
        key: 'object.unfinished.id',
        value: 'unfinished',
      }),
    ]);
    expect(result.entries.some((entry) => entry.key.endsWith('.type'))).toBe(false);
  });

  it('navigates an object reference to its definition with bounded references', () => {
    const navigationRequest = {
      ...request,
      code: 'objects:\n  origin:\n    type: point\n    at: [0, 0]\n  edge:\n    type: line\n    from: origin\n    to: [10, 0]\n',
    };
    const result = service.analyzeNavigation(navigationRequest, { line: 6, character: 13 });

    expect(result.locations).toEqual([
      {
        documentId: 'doc-1',
        range: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
        targetId: 'origin',
        kind: 'definition',
      },
      {
        documentId: 'doc-1',
        range: { start: { line: 6, character: 10 }, end: { line: 6, character: 16 } },
        targetId: 'origin',
        kind: 'reference',
      },
    ]);
  });

  it('reports measured whole-document fallback work for a local edit', () => {
    const previousCode = 'objects:\n  origin:\n    type: point\n    at: [0, 0]\n';
    const result = service.analyzeDocument({
      ...request,
      code: previousCode.replace('[0, 0]', '[1, 0]'),
      previousCode,
    });

    const currentCode = previousCode.replace('[0, 0]', '[1, 0]');
    const currentLine = currentCode.split('\n')[3];
    expect(result.analysisWork).toMatchObject({
      strategy: 'full-document-semantic-fallback',
      changedLineCount: 1,
      inspectedLineCount: 5,
      inspectedCodeUnits: currentCode.length,
      withinChangedLineBudget: true,
      fallbackReason: 'core-semantic-dependencies',
    });
    expect(result.analysisWork.changedRange).toEqual({
      start: { line: 3, character: 0 },
      end: { line: 3, character: currentLine.length },
    });
  });

  it('makes validation readiness explicit without claiming resolve-ready', () => {
    expect(service.analyzeValidation({ ...request, code: '' }).readiness).toBe('partial');
    expect(service.analyzeValidation({
      ...request,
      code: 'objects:\n  first:\n    type: line\n',
    }).readiness).toBe('invalid');
  });

  it('opts into core-backed semantic and resolve-ready validation explicitly', () => {
    const validCode = 'objects:\n  origin:\n    type: point\n    at: [0, 0]\n';

    expect(service.analyzeValidation({
      ...request,
      code: validCode,
      validationTarget: 'semantic',
    }).readiness).toBe('semantically-valid');
    expect(service.analyzeValidation({
      ...request,
      code: validCode,
      validationTarget: 'resolve-ready',
    }).readiness).toBe('resolve-ready');
  });

  it('does not overclaim resolve-ready when core reports a semantic reference error', () => {
    const result = service.analyzeValidation({
      ...request,
      validationTarget: 'resolve-ready',
      code: 'objects:\n  edge:\n    type: line\n    from: missing\n    to: [1, 1]\n',
    });

    expect(result.readiness).toBe('invalid');
    expect(result.diagnostics.some((diagnostic) => diagnostic.severity === 1)).toBe(true);
  });

  it('rejects stale results when any document or request identity changes', () => {
    const result = service.analyzeDocument(request);
    const current = { documentId: 'doc-1', version: 7, requestId: 'request-7' };

    expect(isCurrentDocumentAnalysis(result, current)).toBe(true);
    expect(isStaleDocumentAnalysis(result, { ...current, documentId: 'doc-2' })).toBe(true);
    expect(isStaleDocumentAnalysis(result, { ...current, version: 8 })).toBe(true);
    expect(isStaleDocumentAnalysis(result, { ...current, requestId: 'request-8' })).toBe(true);
  });

  it('makes invalid, partial, recovered, and stale states explicit', () => {
    const invalid = service.analyzeDocument({
      ...request,
      version: 1,
      requestId: 'request-1',
      code: 'objects:\n  first:\n    type: line\n',
    });
    expect(invalid.readiness).toBe('invalid');
    expect(invalid.recoveryState).toBe('invalid');

    const partial = service.analyzeDocument({
      ...request,
      version: 2,
      requestId: 'request-2',
      code: '',
      previousAnalysis: {
        documentId: invalid.documentId,
        version: invalid.version,
        readiness: invalid.readiness,
        recoveryState: invalid.recoveryState,
      },
    });
    expect(partial.readiness).toBe('partial');
    expect(partial.recoveryState).toBe('partial');

    const recovered = service.analyzeDocument({
      ...request,
      version: 3,
      requestId: 'request-3',
      code: 'objects:\n  origin:\n    type: point\n    at: [0, 0]\n',
      previousAnalysis: {
        documentId: partial.documentId,
        version: partial.version,
        readiness: partial.readiness,
        recoveryState: partial.recoveryState,
      },
    });
    expect(recovered.readiness).toBe('structurally-valid');
    expect(recovered.recoveryState).toBe('recovered');

    const current = {
      documentId: recovered.documentId,
      version: recovered.version,
      requestId: recovered.requestId,
    };
    expect(getDocumentAnalysisDisposition(invalid, current)).toBe('stale');
    expect(acceptCurrentDocumentAnalysis(invalid, current)).toBeNull();
    expect(getDocumentAnalysisDisposition(recovered, current)).toBe('current');
    expect(acceptCurrentDocumentAnalysis(recovered, current)).toBe(recovered);
  });
});
