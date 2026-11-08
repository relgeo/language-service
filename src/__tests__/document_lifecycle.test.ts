import { describe, expect, it } from 'vitest';
import { LanguageServiceDocumentManager } from '../document';
import { CancellationError, CancellationTokenSource, DocumentProtocolError } from '../protocol';

interface LifecycleFixture {
  documentId: string;
  initialVersion: number;
  initialCode: string;
  change: {
    version: number;
    range: { start: { line: number; character: number }; end: { line: number; character: number } };
    rangeLength: number;
    text: string;
  };
  expectedCode: string;
}

const fixture: LifecycleFixture = {
  documentId: 'fixture-document',
  initialVersion: 1,
  initialCode: 'objects:\n  origin:\n    type: point\n    at: [0, 0]\n',
  change: {
    version: 2,
    range: {
      start: { line: 3, character: 8 },
      end: { line: 3, character: 14 },
    },
    rangeLength: 6,
    text: '[1, 0]',
  },
  expectedCode: 'objects:\n  origin:\n    type: point\n    at: [1, 0]\n',
};

function expectProtocolError(code: DocumentProtocolError['code'], action: () => unknown): void {
  try {
    action();
    throw new Error(`Expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(DocumentProtocolError);
    expect((error as DocumentProtocolError).code).toBe(code);
  }
}

describe('LanguageServiceDocumentManager', () => {
  it('opens, changes, and closes documents with strict monotonic versions', () => {
    const manager = new LanguageServiceDocumentManager();
    const opened = manager.createDocument({
      documentId: fixture.documentId,
      version: fixture.initialVersion,
      code: fixture.initialCode,
      sourceRevision: 'fixture-v1',
    });
    expect(opened).toMatchObject({ documentId: fixture.documentId, version: 1, code: fixture.initialCode });

    const changed = manager.changeDocument({
      documentId: fixture.documentId,
      version: fixture.change.version,
      changes: [{
        range: fixture.change.range,
        rangeLength: fixture.change.rangeLength,
        text: fixture.change.text,
      }],
      sourceRevision: 'fixture-v2',
    });
    expect(changed.snapshot).toMatchObject({ version: 2, code: fixture.expectedCode, sourceRevision: 'fixture-v2' });
    expect(changed.changedRange).toEqual({
      start: { line: 3, character: 9 },
      end: { line: 3, character: 10 },
    });

    expectProtocolError('VERSION_OUT_OF_ORDER', () => manager.changeDocument({
      documentId: fixture.documentId,
      version: 4,
      changes: [{ text: fixture.expectedCode }],
    }));
    expectProtocolError('DOCUMENT_ALREADY_OPEN', () => manager.openDocument({
      documentId: fixture.documentId,
      version: 2,
      code: fixture.expectedCode,
    }));

    manager.closeDocument({ documentId: fixture.documentId, version: 2 });
    expectProtocolError('DOCUMENT_NOT_OPEN', () => manager.getDocument(fixture.documentId));
  });

  it('rejects malformed ranges, full-change mixes, and invalid identities', () => {
    const manager = new LanguageServiceDocumentManager();
    expectProtocolError('INVALID_REQUEST', () => manager.openDocument({
      documentId: '',
      version: 0,
      code: '',
    }));
    expectProtocolError('INVALID_REQUEST', () => manager.openDocument({
      documentId: 'bad-metadata',
      version: 0,
      code: '',
      sourceRevision: 42 as unknown as string,
    }));
    manager.openDocument({ documentId: 'malformed', version: 0, code: 'objects:\n' });

    expectProtocolError('INVALID_CHANGE_RANGE', () => manager.changeDocument({
      documentId: 'malformed',
      version: 1,
      changes: [{ range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } }, text: 'x' }],
    }));
    expectProtocolError('INVALID_CHANGE_RANGE', () => manager.changeDocument({
      documentId: 'malformed',
      version: 1,
      changes: [{ text: 'full' }, { text: 'second' }],
    }));
    expectProtocolError('INVALID_CHANGE_RANGE', () => manager.changeDocument({
      documentId: 'malformed',
      version: 1,
      changes: [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
        rangeLength: 1,
        text: 'x',
      }],
    }));
  });

  it('publishes current diagnostics and makes request retries deterministic', () => {
    const manager = new LanguageServiceDocumentManager();
    manager.openDocument({
      documentId: 'publish',
      version: 0,
      code: fixture.initialCode,
      sourceRevision: 'source-0',
    });

    const first = manager.analyze({ documentId: 'publish', requestId: 'request-0' });
    expect(first.result.resultKind).toBe('analysis');
    expect(first.result.documentId).toBe('publish');
    expect(first.publication).toMatchObject({ documentId: 'publish', version: 0, requestId: 'request-0' });
    expect(manager.getPublishedDiagnostics('publish')).toMatchObject({ version: 0, requestId: 'request-0' });

    const retry = manager.analyze({ documentId: 'publish', requestId: 'request-0' });
    expect(retry).toBe(first);
    expect(retry.responseSequence).toBe(1);

    manager.changeDocument({
      documentId: 'publish',
      version: 1,
      changes: [{ text: 'objects:\n  edge:\n    type: line\n' }],
    });
    expect(manager.getPublishedDiagnostics('publish')).toBeUndefined();
    const second = manager.analyze({ documentId: 'publish', requestId: 'request-1' });
    expect(second.responseSequence).toBe(2);
    expect(second.result.version).toBe(1);
    expectProtocolError('STALE_RESULT', () => manager.publishDiagnostics(first.result));
  });

  it('propagates protocol identity to completion, hover, schema, and tokens', () => {
    const manager = new LanguageServiceDocumentManager();
    manager.openDocument({ documentId: 'editor', version: 3, code: fixture.initialCode });

    const completion = manager.complete('editor', { line: 1, character: 2 }, { requestId: 'completion-3' });
    const hover = manager.hover('editor', { line: 1, character: 4 }, { requestId: 'hover-3' });
    const metadata = manager.metadata('editor', { requestId: 'metadata-3' });
    const navigation = manager.navigation('editor', { line: 1, character: 5 }, { requestId: 'navigation-3' });
    const tokens = manager.semanticTokens('editor', { requestId: 'tokens-3' });
    const schema = manager.schema('editor', { requestId: 'schema-3' });

    expect(completion).toMatchObject({ documentId: 'editor', version: 3, requestId: 'completion-3', resultKind: 'completion' });
    expect(hover).toMatchObject({ documentId: 'editor', version: 3, requestId: 'hover-3', resultKind: 'hover' });
    expect(metadata).toMatchObject({ documentId: 'editor', version: 3, requestId: 'metadata-3', resultKind: 'metadata' });
    expect(navigation).toMatchObject({ documentId: 'editor', version: 3, requestId: 'navigation-3', resultKind: 'navigation' });
    expect(tokens).toMatchObject({ documentId: 'editor', version: 3, requestId: 'tokens-3', resultKind: 'tokens' });
    expect(tokens.semanticTokens.length).toBeGreaterThan(0);
    expect(schema).toMatchObject({ documentId: 'editor', version: 3, requestId: 'schema-3', resultKind: 'schema' });
    expect(schema.schema).toHaveProperty('properties');
  });

  it('honors cancellation before and after a request', () => {
    const manager = new LanguageServiceDocumentManager();
    manager.openDocument({ documentId: 'cancel', version: 0, code: fixture.initialCode });
    const source = new CancellationTokenSource();
    source.cancel();
    expect(() => manager.analyze({ documentId: 'cancel', requestId: 'cancelled', token: source.token }))
      .toThrowError(CancellationError);

    const completionSource = new CancellationTokenSource();
    const completion = manager.complete('cancel', { line: 1, character: 2 }, {
      requestId: 'completion-before-cancel',
      token: completionSource.token,
    });
    expect(completion.requestId).toBe('completion-before-cancel');
    completionSource.cancel();
    expect(() => manager.semanticTokens('cancel', {
      requestId: 'tokens-cancelled',
      token: completionSource.token,
    })).toThrowError(CancellationError);
  });
});
