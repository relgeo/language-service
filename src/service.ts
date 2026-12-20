import { collectDiagnostics, parseRelGeo, resolveGeometry } from '@relgeo/core';
import { CompletionItem, Diagnostic, DiagnosticSeverity, CompletionItemKind, Hover } from 'vscode-languageserver-types';
import { KEYWORDS, OBJECT_TYPES, OBJECT_ANCHORS, PLACE_FIELDS, GEOMETRY_FUNCTIONS, MATH_FUNCTIONS, COLLECTION_FUNCTIONS, STRING_FUNCTIONS, INTERSECTION_SELECTORS, getCompletionsForType, VIEW_FIELDS, SHEET_FIELDS, SHEET_VIEW_PLACEMENT_FIELDS, ON_NAMESPACES, ON_POINT_FIELDS, ON_PATH_FIELDS, META_FIELDS, REPEAT_ALONG_FIELDS, SCENE_FIELDS } from './completions';
import { type RelGeoSemanticLine, tokenizeRelGeoDocument } from './tokens';
import {
  createCompletionResult,
  createAnalysisResult,
  createDiagnosticsResult,
  createHoverResult,
  createMetadataResult,
  createNavigationResult,
  createValidationResult,
  getRecoveryState,
  assertValidPosition,
  type LanguageServiceDiagnostic,
  type DocumentAnalysisRequest,
  type DocumentAnalysisResult,
  type DiagnosticsResult,
  type CompletionResult,
  type HoverResult,
  type MetadataResult,
  type NavigationResult,
  type ValidationResult,
  type ValidationReadiness,
  type ValidationTarget,
} from './protocol';
import { RELGEO_SCHEMA } from './schema';
import { getAnalysisWorkPlan } from './analysis';

export class RelGeoLanguageService {
  private parseYamlLineKey(trimmed: string): string | undefined {
    const match = trimmed.match(/^("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^:#][^:]*?)\s*:(?:\s*.*)?$/);
    if (!match) return undefined;
    const rawKey = match[1].trim();
    if (
      (rawKey.startsWith('"') && rawKey.endsWith('"')) ||
      (rawKey.startsWith("'") && rawKey.endsWith("'"))
    ) {
      return rawKey.slice(1, -1);
    }
    return rawKey;
  }

  private parseYamlKey(trimmed: string): string | undefined {
    const key = this.parseYamlLineKey(trimmed);
    if (!key || !/:\s*$/.test(trimmed)) return undefined;
    return key;
  }

  private getObjectTypeById(code: string, id: string): string | undefined {
    // Simple heuristic: look for "id:" followed by "type: typeName"
    const lines = code.split('\n');
    let inObjects = false;
    let objectsIndent = 0;
    let currentId = '';
    
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const indent = line.search(/\S/);
      const trimmed = line.trim();
      
      if (trimmed === 'objects:') {
        inObjects = true;
        objectsIndent = indent;
        continue;
      }
      if (inObjects && indent <= objectsIndent && trimmed !== '') {
        inObjects = false;
        continue;
      }
      
      if (inObjects) {
        const key = this.parseYamlKey(trimmed);
        if (indent === objectsIndent + 2 && key) {
          currentId = key;
        } else if (indent === objectsIndent + 4 && trimmed.startsWith('type:') && currentId === id) {
          return trimmed.split(':')[1].trim();
        }
      }
    }
    return undefined;
  }

  private tryParseDoc(code: string, lineIndex: number): any {
    try {
      return parseRelGeo(code, { mode: 'editor' });
    } catch (e) {
      try {
        const lines = code.split('\n');
        lines[lineIndex] = '';
        return parseRelGeo(lines.join('\n'), { mode: 'editor' });
      } catch (e2) {
        return undefined;
      }
    }
  }

  private getAllObjects(code: string): { id: string, type: string }[] {
    const lines = code.split('\n');
    let inObjects = false;
    let objectsIndent = 0;
    let currentId = '';
    const result: { id: string, type: string }[] = [];
    
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const indent = line.search(/\S/);
      const trimmed = line.trim();
      
      if (trimmed === 'objects:') {
        inObjects = true;
        objectsIndent = indent;
        continue;
      }
      if (inObjects && indent <= objectsIndent && trimmed !== '') {
        inObjects = false;
        continue;
      }
      
      if (inObjects) {
        const key = this.parseYamlKey(trimmed);
        if (indent === objectsIndent + 2 && key) {
          currentId = key;
        } else if (indent === objectsIndent + 4 && trimmed.startsWith('type:')) {
          const type = trimmed.split(':')[1].trim();
          result.push({ id: currentId, type });
        }
      }
    }
    return result;
  }

  private getObjectReferenceCompletions(code: string, allowedTypes?: Set<string>): CompletionItem[] {
    return this.getAllObjects(code)
      .filter((object) => !allowedTypes || allowedTypes.has(object.type))
      .map((object) => ({
        label: object.id,
        kind: CompletionItemKind.Reference,
        detail: object.type,
        documentation: `Reference to ${object.type} object "${object.id}"`,
      }));
  }

  private mergeCompletionItems(...groups: CompletionItem[][]): CompletionItem[] {
    const seen = new Set<string>();
    const merged: CompletionItem[] = [];
    for (const group of groups) {
      for (const item of group) {
        if (seen.has(item.label)) continue;
        seen.add(item.label);
        merged.push(item);
      }
    }
    return merged;
  }

  private isIntersectionSelectorContext(line: string): boolean {
    return /intersection\(\s*[^,]+,\s*[^,()]+,\s*[^)]*$/.test(line);
  }

  private parseDotNotationObjectId(beforeCursor: string): { objectId: string; isIndexed: boolean } | null {
    const match = beforeCursor.match(/(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)'|([\w\d_&-]+))(?:\[\d+\])?\.[\w\d_&-]*$/);
    if (!match) return null;
    const objectId = match[1] ?? match[2] ?? match[3];
    return {
      objectId,
      isIndexed: /\[\d+\]\.[\w\d_&-]*$/.test(beforeCursor),
    };
  }

  /**
   * Provides diagnostics for a RelGeo document
   */
  getDiagnostics(code: string, includeResolution = false): LanguageServiceDiagnostic[] {
    const lines = code.split('\n');
    const findLineForPath = (pathStr?: string): number => {
      if (!pathStr) return 0;
      const parts = pathStr
        .split('.')
        .map((part) => part.replace(/\[\d+\]/g, ''))
        .filter(Boolean);
      let currentLine = 0;
      let targetIndent = 0;

      for (const part of parts) {
        // Find the line that matches `${part}:` with appropriate indentation
        let found = false;
        for (let i = currentLine; i < lines.length; i++) {
          const line = lines[i];
          const indent = line.search(/\S/);
          const key = this.parseYamlLineKey(line.trim());
          if (key === part && indent >= targetIndent) {
            currentLine = i;
            targetIndent = indent + 1; // next part must be deeper
            found = true;
            break;
          }
        }
        if (!found) return currentLine; // Fallback to last known good line
      }
      return currentLine;
    };

    return collectDiagnostics(code, {
      mode: 'validate',
      includeResolution,
    }).map((diagnostic) => {
      const fallbackLine = findLineForPath(
        diagnostic.path ?? (diagnostic.objectId ? `objects.${diagnostic.objectId}` : undefined),
      );
      const line = diagnostic.range?.start.line ?? fallbackLine;
      const endLine = diagnostic.range?.end.line ?? line;
      const safeStartLine = Math.max(0, Math.min(line, Math.max(0, lines.length - 1)));
      const safeEndLine = Math.max(0, Math.min(endLine, Math.max(0, lines.length - 1)));
      const startCharacter = Math.max(
        0,
        Math.min(diagnostic.range?.start.column ?? 0, lines[safeStartLine]?.length ?? 0),
      );
      const endCharacter = Math.max(
        0,
        Math.min(diagnostic.range?.end.column ?? lines[safeEndLine]?.length ?? 0, lines[safeEndLine]?.length ?? 0),
      );
      const severity = diagnostic.severity === 'warning'
        ? DiagnosticSeverity.Warning
        : diagnostic.severity === 'info'
          ? DiagnosticSeverity.Information
          : DiagnosticSeverity.Error;

      const range = {
        start: { line: safeStartLine, character: startCharacter },
        end: { line: safeEndLine, character: endCharacter },
      };
      if (range.end.line < range.start.line
        || (range.end.line === range.start.line && range.end.character < range.start.character)) {
        range.end = { ...range.start };
      }
      const provenance = [{
        source: 'core' as const,
        specVersion: '0.5',
      }];
      const relatedInformation = diagnostic.dependencyChain?.map((dependencyId, index) => ({
        location: {
          uri: `relgeo://dependency/${encodeURIComponent(dependencyId)}`,
          range,
        },
        message: `Dependency ${index + 1}: ${dependencyId}`,
      }));

      const projected: LanguageServiceDiagnostic = {
        range: {
          ...range,
        },
        message: diagnostic.message,
        severity,
        code: String(diagnostic.code),
        source: diagnostic.phase === 'parse' ? 'relgeo-parser' : 'relgeo-core',
        relatedInformation,
        phase: diagnostic.phase,
        path: diagnostic.path,
        objectId: diagnostic.objectId,
        dependencyChain: diagnostic.dependencyChain,
        origin: diagnostic.origin,
        expected: diagnostic.expected,
        actual: diagnostic.actual,
        provenance,
      };
      return projected;
    });
  }

  /**
   * Returns the published schema through the documented service API.
   */
  getSchema() {
    return RELGEO_SCHEMA;
  }

  /**
   * Analyze a document with explicit identity fields so hosts can reject
   * responses that no longer match their active document/request.
   */
  analyzeDocument(request: DocumentAnalysisRequest): DocumentAnalysisResult {
    const validationTarget = request.validationTarget ?? 'structural';
    const diagnostics = this.getDiagnostics(request.code, validationTarget !== 'structural');
    const readiness = this.getValidationReadiness(request.code, diagnostics, validationTarget);
    return createAnalysisResult(
      request,
      readiness,
      getRecoveryState(request, readiness),
      getAnalysisWorkPlan(request.previousCode, request.code),
      diagnostics,
      this.getSemanticTokens(request.code),
    );
  }

  analyzeDiagnostics(request: DocumentAnalysisRequest): DiagnosticsResult {
    return createDiagnosticsResult(
      request,
      this.getDiagnostics(request.code, request.validationTarget !== 'structural'),
    );
  }

  analyzeValidation(request: DocumentAnalysisRequest): ValidationResult {
    const validationTarget = request.validationTarget ?? 'structural';
    const diagnostics = this.getDiagnostics(request.code, validationTarget !== 'structural');
    const readiness = this.getValidationReadiness(request.code, diagnostics, validationTarget);
    return createValidationResult(
      request,
      readiness,
      getRecoveryState(request, readiness),
      diagnostics,
    );
  }

  analyzeCompletion(
    request: DocumentAnalysisRequest,
    position: { line: number; character: number },
  ): CompletionResult {
    assertValidPosition(position);
    return createCompletionResult(request, position, this.getCompletions(request.code, position));
  }

  analyzeHover(
    request: DocumentAnalysisRequest,
    position: { line: number; character: number },
  ): HoverResult {
    assertValidPosition(position);
    return createHoverResult(request, position, this.getHover(request.code, position));
  }

  /**
   * Returns bounded source metadata without claiming resolved geometry values.
   * Core remains the source of truth for semantic/runtime metadata; this
   * producer only projects stable object identity, declared type ranges, and
   * bounded reference-shaped fields. It does not resolve those references.
   */
  analyzeMetadata(request: DocumentAnalysisRequest): MetadataResult {
    return createMetadataResult(request, this.getMetadata(request.code));
  }

  private getMetadata(code: string): MetadataResult['entries'] {
    const lines = code.split('\n');
    const entries: MetadataResult['entries'] = [];
    let inObjects = false;
    let objectsIndent = -1;
    let currentId: { id: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } } | null = null;

    const unquote = (value: string): string => {
      const trimmed = value.trim();
      if ((trimmed.startsWith('"') && trimmed.endsWith('"'))
        || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
      }
      return trimmed;
    };

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      const trimmed = line.trim();
      const indent = line.search(/\S/);
      if (trimmed === 'objects:') {
        inObjects = true;
        objectsIndent = indent;
        continue;
      }
      if (!inObjects || indent === -1) continue;
      if (indent <= objectsIndent && trimmed !== '') {
        inObjects = false;
        currentId = null;
        continue;
      }

      const objectMatch = line.match(/^(\s*)("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^:#][^:]*?)\s*:\s*$/);
      if (objectMatch && indent === objectsIndent + 2) {
        const rawId = objectMatch[2].trim();
        const id = unquote(rawId);
        const startCharacter = line.indexOf(rawId);
        const range = {
          start: { line: lineIndex, character: startCharacter },
          end: { line: lineIndex, character: startCharacter + rawId.length },
        };
        currentId = { id, range };
        entries.push({
          key: `object.${id}.id`,
          value: id,
          range,
          targetId: id,
        });
        continue;
      }

      if (!currentId || indent !== objectsIndent + 4) continue;
      const typeMatch = line.match(/^\s*type\s*:\s*("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s#]+)/);
      if (typeMatch) {
        const rawType = typeMatch[1];
        const type = unquote(rawType);
        const startCharacter = line.indexOf(rawType, objectsIndent + 4);
        entries.push({
          key: `object.${currentId.id}.type`,
          value: type,
          range: {
            start: { line: lineIndex, character: startCharacter },
            end: { line: lineIndex, character: startCharacter + rawType.length },
          },
          targetId: currentId.id,
        });
      }

      const referenceMatch = line.match(/^\s*(from|through|to|target|use)\s*:\s*("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^\s#]+)\s*(?:#.*)?$/);
      if (referenceMatch) {
        const field = referenceMatch[1];
        const rawTarget = referenceMatch[2];
        const targetId = unquote(rawTarget);
        const startCharacter = line.indexOf(rawTarget, objectsIndent + 4);
        entries.push({
          key: `object.${currentId.id}.${field}`,
          value: targetId,
          range: {
            start: { line: lineIndex, character: startCharacter },
            end: { line: lineIndex, character: startCharacter + rawTarget.length },
          },
          targetId,
        });
      }
    }

    return entries;
  }

  /**
   * Returns the definition and bounded source references for an object ID.
   * This covers one stable semantic relation without pretending to be a
   * complete AST/reference index.
   */
  analyzeNavigation(
    request: DocumentAnalysisRequest,
    position: { line: number; character: number },
  ): NavigationResult {
    return createNavigationResult(request, this.getNavigation(request.code, request.documentId, position));
  }

  private getNavigation(
    code: string,
    documentId: string,
    position: { line: number; character: number },
  ): NavigationResult['locations'] {
    const lines = code.split('\n');
    const definitions = new Map<string, NavigationResult['locations'][number]['range']>();
    let inObjects = false;
    let objectsIndent = -1;

    const normalize = (value: string): string => {
      const trimmed = value.trim();
      if ((trimmed.startsWith('"') && trimmed.endsWith('"'))
        || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
        return trimmed.slice(1, -1);
      }
      return trimmed;
    };

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      const trimmed = line.trim();
      const indent = line.search(/\S/);
      if (trimmed === 'objects:') {
        inObjects = true;
        objectsIndent = indent;
        continue;
      }
      if (inObjects && indent !== -1 && indent <= objectsIndent && trimmed !== '') {
        inObjects = false;
      }
      if (!inObjects) continue;

      const match = line.match(/^(\s*)("(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[^:#][^:]*?)\s*:\s*$/);
      if (!match || indent !== objectsIndent + 2) continue;
      const rawId = match[2].trim();
      const id = normalize(rawId);
      const startCharacter = line.indexOf(rawId);
      definitions.set(id, {
        start: { line: lineIndex, character: startCharacter },
        end: { line: lineIndex, character: startCharacter + rawId.length },
      });
    }

    const tokenPattern = /"(?:[^"\\]|\\.)+"|'(?:[^'\\]|\\.)+'|[\w&-]+/g;
    const line = lines[position.line] ?? '';
    let selected: { value: string; range: NavigationResult['locations'][number]['range'] } | null = null;
    for (const match of line.matchAll(tokenPattern)) {
      const raw = match[0];
      const startCharacter = match.index ?? 0;
      const endCharacter = startCharacter + raw.length;
      if (position.character >= startCharacter && position.character <= endCharacter) {
        selected = {
          value: normalize(raw),
          range: {
            start: { line: position.line, character: startCharacter },
            end: { line: position.line, character: endCharacter },
          },
        };
        break;
      }
    }
    if (!selected || !definitions.has(selected.value)) return [];

    const definition = definitions.get(selected.value)!;
    const locations: NavigationResult['locations'] = [{
      documentId,
      range: definition,
      targetId: selected.value,
      kind: 'definition',
    }];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      for (const match of lines[lineIndex].matchAll(tokenPattern)) {
        const raw = match[0];
        const startCharacter = match.index ?? 0;
        const range = {
          start: { line: lineIndex, character: startCharacter },
          end: { line: lineIndex, character: startCharacter + raw.length },
        };
        if (normalize(raw) !== selected.value
          || (range.start.line === definition.start.line
            && range.start.character === definition.start.character)) continue;
        locations.push({ documentId, range, targetId: selected.value, kind: 'reference' });
      }
    }
    return locations;
  }

  private getValidationReadiness(
    code: string,
    diagnostics: Diagnostic[],
    target: ValidationTarget = 'structural',
  ): ValidationReadiness {
    if (code.trim().length === 0) return 'partial';
    if (diagnostics.some((diagnostic) => diagnostic.severity === DiagnosticSeverity.Error)) {
      return 'invalid';
    }
    if (target === 'semantic') return 'semantically-valid';
    if (target === 'resolve-ready') return 'resolve-ready';
    return 'structurally-valid';
  }

  /**
   * Provides semantic-ish token spans for RelGeo source consumers.
   */
  getSemanticTokens(code: string): RelGeoSemanticLine[] {
    return tokenizeRelGeoDocument(code);
  }

  /**
   * Provides hover information (types and current resolved values)
   */
  getHover(code: string, position: { line: number; character: number }): Hover | null {
    const lines = code.split('\n');
    const currentLine = lines[position.line] || '';
    
    // Find the word under cursor
    const beforeCursor = currentLine.slice(0, position.character);
    const afterCursor = currentLine.slice(position.character);
    
    const quotedWord = currentLine.match(/(["'])([^"']*)\1/gu)?.find((candidate) => {
      const start = currentLine.indexOf(candidate) + 1;
      const end = start + candidate.length - 2;
      return position.character >= start && position.character <= end;
    });
    const quotedStart = quotedWord === undefined ? -1 : currentLine.indexOf(quotedWord) + 1;
    const quotedValue = quotedWord?.slice(1, -1);
    const wordBefore = quotedValue !== undefined
      ? { 0: quotedValue, index: quotedStart, length: quotedValue.length }
      : beforeCursor.match(/[\w\d_&-]+\.?[\w\d_&-]*$/);
    const wordAfter = quotedValue !== undefined
      ? { 0: '', length: 0 }
      : afterCursor.match(/^[\w\d_&-]*/);
    
    if (!wordBefore) return null;
    
    const fullWord = wordBefore[0] + (wordAfter ? wordAfter[0] : '');
    const wordStart = quotedValue !== undefined
      ? quotedStart
      : Math.max(0, position.character - wordBefore[0].length);
    const hoverRange = {
      start: { line: position.line, character: wordStart },
      end: { line: position.line, character: wordStart + fullWord.length },
    };

    // Function names can also be object IDs. Only show function help at a call.
    if (currentLine.slice(wordStart + fullWord.length).trimStart().startsWith('(')) {
      const functionItem = [...GEOMETRY_FUNCTIONS, ...MATH_FUNCTIONS, ...STRING_FUNCTIONS, ...COLLECTION_FUNCTIONS]
        .find((item) => item.label === fullWord);
      if (functionItem?.documentation) {
        const documentation = typeof functionItem.documentation === 'string'
          ? functionItem.documentation : functionItem.documentation.value;
        return { contents: { kind: 'markdown', value: documentation }, range: hoverRange };
      }
    }
    
    // Try to resolve the whole document to get values
    let resolved: any;
    try {
      const doc = parseRelGeo(code, { mode: 'editor' });
      resolved = resolveGeometry(doc);
    } catch (e) {
      // If resolution fails, we can still show basic type info from the word itself
    }

    // 1. Check if it's a direct object ID
    if (resolved && resolved.objects[fullWord]) {
      const obj = resolved.objects[fullWord];
      let content = `**Object: ${fullWord}** (${obj.type})\n\n`;
      if (obj.type === 'point') {
        content += `x: ${obj.x.toFixed(2)}, y: ${obj.y.toFixed(2)}`;
      } else if (obj.type === 'line') {
        content += `length: ${obj.length.toFixed(2)}`;
      }
      return { contents: { kind: 'markdown', value: content }, range: hoverRange };
    }

    // 2. Check for dot notation (e.g. "Panel.center.x")
    if (fullWord.includes('.')) {
      const parts = fullWord.split('.');
      const objectId = parts[0];
      const property = parts[1];
      
      if (resolved && resolved.objects[objectId]) {
        const obj = resolved.objects[objectId];
        // Handle coordinates/anchors
        if (property === 'x' || property === 'y') {
            const val = obj[property];
            return { contents: { kind: 'markdown', value: `**${fullWord}**\n\nValue: ${val.toFixed(2)}` }, range: hoverRange };
        }
        // Handle common anchors
        if (obj[property] && typeof obj[property] === 'object' && 'x' in obj[property]) {
            const pt = obj[property];
            return { contents: { kind: 'markdown', value: `**${fullWord}**\n\nLocation: (${pt.x.toFixed(2)}, ${pt.y.toFixed(2)})` }, range: hoverRange };
        }
        // Handle scalar properties (length, width, etc.)
        if (typeof obj[property] === 'number') {
            return { contents: { kind: 'markdown', value: `**${fullWord}**\n\nValue: ${obj[property].toFixed(2)}` }, range: hoverRange };
        }
      }
    }

    // Keep syntax/field hover useful when parsing or resolution is incomplete.
    // The completion catalog is the bounded source for this fallback; it does
    // not invent semantic values or documentation outside the active context.
    const contextualItem = this.getCompletions(code, position)
      .find((item) => item.label === fullWord)
      ?? this.getDocumentationItem(fullWord, currentLine);
    if (contextualItem) {
      const documentation = typeof contextualItem.documentation === 'string'
        ? contextualItem.documentation
        : contextualItem.documentation?.value;
      const heading = contextualItem.kind === CompletionItemKind.Class
        ? `Object type: ${fullWord}`
        : `RelGeo field: ${fullWord}`;
      const detail = contextualItem.detail ? ` (${contextualItem.detail})` : '';
      const body = documentation ?? 'Contextual RelGeo syntax entry.';
      return {
        contents: { kind: 'markdown', value: `**${heading}**${detail}\n\n${body}` },
        range: hoverRange,
      };
    }

    return null;
  }

  /**
   * Provides completions based on the current context
   */
  getCompletions(code: string, position: { line: number; character: number }): CompletionItem[] {
    const items = this.getCompletionsInternal(code, position);
    const line = code.split('\n')[position.line] ?? '';
    const beforeCursor = line.slice(0, position.character);
    const quotedToken = beforeCursor.match(/(["'])([\w\d_&-]*)$/);
    const token = quotedToken?.[2] ?? beforeCursor.match(/[\w\d_&-]*$/)?.[0] ?? '';
    const fieldPrefix = beforeCursor.match(/^\s*([\w\d_&-]+)\s*:\s*$/);
    const fieldKey = fieldPrefix?.[1];
    const fieldStart = fieldKey === undefined ? -1 : beforeCursor.indexOf(fieldKey);
    const isRecoveringFieldTypo = fieldKey !== undefined
      && fieldStart >= 0
      && !items.some((item) => item.label === fieldKey)
      && items.some((item) => this.isAtMostOneEditAway(fieldKey, item.label));
    const range = isRecoveringFieldTypo
      ? {
          start: { line: position.line, character: fieldStart },
          end: { line: position.line, character: fieldStart + fieldKey.length },
        }
      : {
          start: {
            line: position.line,
            character: position.character - token.length - (quotedToken ? 1 : 0),
          },
          end: { line: position.line, character: position.character },
        };

    return items.map((item) => ({
      ...item,
      textEdit: item.textEdit ?? {
        range,
        newText: quotedToken && /[^\w-]/.test(item.label)
          ? `${quotedToken[1]}${item.label.replaceAll(quotedToken[1], `\\${quotedToken[1]}`)}${quotedToken[1]}`
          : item.label,
      },
    }));
  }

  private getDocumentationItem(label: string, contextLine = ''): CompletionItem | undefined {
    const enumDocumentation: Record<string, string> = {
      datum: 'Metadata intent for a datum/reference feature.',
      centerline: 'Metadata intent for a centerline feature.',
      baseline: 'Metadata intent for a baseline feature.',
      'clearance-hole': 'Metadata intent for a clearance-hole feature.',
      'cut-boundary': 'Metadata intent for a cut-boundary feature.',
      final: 'Visibility role for final presentation geometry.',
      construction: 'Visibility role for construction geometry.',
      guide: 'Visibility role for guide geometry.',
      hidden: 'Visibility role for hidden geometry.',
      portrait: 'Sheet orientation with height greater than width.',
      landscape: 'Sheet orientation with width greater than height.',
      first: 'Deterministic first-result selector.',
      last: 'Deterministic last-result selector.',
    };
    if (enumDocumentation[label]) {
      const roleContext = /\brole\s*:/.test(contextLine);
      const intentContext = /\bintent\s*:/.test(contextLine);
      const documentation = label === 'centerline' && roleContext
        ? 'Visibility role for centerline geometry.'
        : label === 'centerline' && intentContext
          ? 'Metadata intent for a centerline feature.'
          : enumDocumentation[label];
      return {
        label,
        kind: CompletionItemKind.EnumMember,
        documentation,
      };
    }
    const catalogs = [
      KEYWORDS,
      OBJECT_TYPES,
      OBJECT_ANCHORS.point ?? [],
      PLACE_FIELDS,
      VIEW_FIELDS,
      SHEET_FIELDS,
      SHEET_VIEW_PLACEMENT_FIELDS,
      META_FIELDS,
      ON_NAMESPACES,
      ON_POINT_FIELDS,
      ON_PATH_FIELDS,
      REPEAT_ALONG_FIELDS,
      ...Object.keys(OBJECT_ANCHORS).map((type) => OBJECT_ANCHORS[type]),
    ];
    const item = catalogs.flat().find((candidate) => candidate.label === label);
    if (!item || item.documentation) return item;
    return {
      ...item,
      documentation: `Supported RelGeo ${item.kind === CompletionItemKind.Class ? 'object type' : 'syntax entry'} in the active v0.5 contract.`,
    };
  }

  private isAtMostOneEditAway(left: string, right: string): boolean {
    if (Math.abs(left.length - right.length) > 1) return false;
    if (left === right) return true;

    let leftIndex = 0;
    let rightIndex = 0;
    let edits = 0;
    while (leftIndex < left.length && rightIndex < right.length) {
      if (left[leftIndex] === right[rightIndex]) {
        leftIndex += 1;
        rightIndex += 1;
        continue;
      }
      edits += 1;
      if (edits > 1) return false;
      if (left.length > right.length) leftIndex += 1;
      else if (right.length > left.length) rightIndex += 1;
      else {
        leftIndex += 1;
        rightIndex += 1;
      }
    }
    return edits + (left.length - leftIndex) + (right.length - rightIndex) <= 1;
  }

  private getCompletionsInternal(code: string, position: { line: number; character: number }): CompletionItem[] {
    const lines = code.split('\n');
    const currentLine = lines[position.line] || '';
    const beforeCursor = currentLine.slice(0, position.character);
    const nonWsIndex = beforeCursor.search(/\S/);
    const currentIndent = nonWsIndex === -1 ? beforeCursor.length : nonWsIndex;
    
    // 1. Root level
    if (currentIndent <= 0) {
      return KEYWORDS;
    }

    // 2. Determine Context Chain
    const contextChain: { key: string; indent: number }[] = [];
    let lastIndent = currentIndent;

    for (let i = position.line - 1; i >= 0; i--) {
      const line = lines[i];
      const indent = line.search(/\S/);
      if (indent !== -1 && indent < lastIndent) {
        const trimmed = line.trim();
        const key = this.parseYamlKey(trimmed);
        if (key) {
          contextChain.push({ key, indent });
          lastIndent = indent;
        }
        if (indent === 0) break;
      }
    }

    const path = contextChain.map(c => c.key);

    // 3. Specialized Context Logic
    const currentKey = this.parseYamlLineKey(currentLine.trim());
    if (currentKey && currentKey !== 'type' && currentKey.startsWith('typ')) {
      return OBJECT_TYPES;
    }
    if (path[1] === 'effects' && path[3] === 'components') {
      if (currentKey === 'operation') {
        return ['union', 'subtract'].map(label => ({ label, kind: CompletionItemKind.EnumMember }));
      }
      if (currentKey === 'target' || currentKey === 'tools') {
        const doc = this.tryParseDoc(code, position.line);
        const component = doc?.components?.[path[2]];
        const names = currentKey === 'target'
          ? Object.entries(component?.parameters ?? {}).filter(([, parameter]) =>
              typeof parameter === 'object' && parameter !== null &&
              ['objectRef', 'array', 'collection'].includes(String((parameter as any).type))).map(([name]) => name)
          : Object.keys(component?.objects ?? {});
        return names.map(label => ({ label, kind: CompletionItemKind.Variable }));
      }
    }

    // Inside 'place' block
    if (path.includes('place')) {
      return PLACE_FIELDS;
    }

    if (path.includes('along') || currentLine.trim().startsWith('along:')) {
      if (currentLine.trim().startsWith('target:')) {
        const allowedTypes = ['line', 'circle', 'ellipse', 'rect', 'arc', 'quadratic', 'cubic', 'path', 'polygon'];
        const objects = this.getAllObjects(code).filter(o => allowedTypes.includes(o.type));
        return objects.map(o => ({
          label: o.id,
          kind: CompletionItemKind.Variable,
          detail: o.type
        }));
      }
      return REPEAT_ALONG_FIELDS;
    }

    if (path[1] === 'effects' && path.includes('components')) {
      return [
        { label: 'operation', kind: CompletionItemKind.Property, documentation: 'Boolean operation: union or subtract' },
        { label: 'target', kind: CompletionItemKind.Property, documentation: 'Name of the component reference parameter' },
        { label: 'tools', kind: CompletionItemKind.Property, documentation: 'Internal component object references' },
      ];
    }

    // Inside a component definition (e.g. components -> componentId -> [here])
    if (path.indexOf('components') === 1) {
      return [
        { label: 'parameters', kind: CompletionItemKind.Property, documentation: 'Dynamic parameters for the component' },
        { label: 'objects', kind: CompletionItemKind.Property, documentation: 'Geometric objects inside the component' },
        { label: 'effects', kind: CompletionItemKind.Property, documentation: 'Boolean effects on bound target objects' },
        { label: 'exports', kind: CompletionItemKind.Property, documentation: 'Exported anchors or values' },
      ];
    }

    // Inside a view definition (e.g. views -> viewId -> [here])
    if (path.length === 1 && path[0] === 'scene') {
      return SCENE_FIELDS;
    }

    // Inside a view definition (e.g. views -> viewId -> [here])
    if (path.indexOf('views') === 1 && path.indexOf('sheets') === -1) {
      return VIEW_FIELDS;
    }

    // Inside a sheet definition (e.g. sheets -> sheetId -> [here])
    if (path.indexOf('sheets') === 1) {
      return SHEET_FIELDS;
    }

    // Inside a sheet's view list placement (e.g. sheets -> sheetId -> views -> [item] -> [here])
    if (path.indexOf('views') === 0 && path.indexOf('sheets') === 2) {
      return SHEET_VIEW_PLACEMENT_FIELDS;
    }

    // Inside 'params' block of a component instance
    if (path[0] === 'params' && path[1]) {
      const doc = this.tryParseDoc(code, position.line);

      if (doc && doc.objects?.[path[1]]) {
        const obj = doc.objects[path[1]];
        if (obj.type === 'component') {
          const use = obj.use;
          if (use && doc.components?.[use]) {
            const comp = doc.components[use];
            if (comp.parameters) {
              return Object.keys(comp.parameters).map(paramKey => {
                const param = comp.parameters![paramKey];
                const defVal = typeof param === 'object' && param !== null ? (param.default !== undefined ? String(param.default) : '') : String(param);
                const desc = typeof param === 'object' && param !== null && param.description ? param.description : `Component parameter (default: ${defVal})`;
                return {
                  label: paramKey,
                  kind: CompletionItemKind.Property,
                  documentation: desc,
                  detail: typeof param === 'object' && param !== null && param.type ? param.type : 'number'
                };
              });
            }
          }
        }
      }
    }

    // Inside 'objects' block
    const objectsIdx = path.indexOf('objects');
    // Check for dot notation autocomplete (e.g. "obj." or "obj[0].")
    const dotAccess = this.parseDotNotationObjectId(beforeCursor);
    if (dotAccess) {
      const { objectId, isIndexed } = dotAccess;
      const doc = this.tryParseDoc(code, position.line);

      if (doc && doc.objects?.[objectId]) {
        const obj = doc.objects[objectId];
        if (obj.type === 'component') {
          const use = obj.use;
          if (use && doc.components?.[use]) {
            const comp = doc.components[use];
            if (comp.exports) {
              return Object.keys(comp.exports).map(expKey => ({
                label: expKey,
                kind: CompletionItemKind.EnumMember,
                documentation: `Exported anchor from component "${use}": ${comp.exports![expKey]}`
              }));
            } else {
              // Fallback to internal objects if no exports defined
              if (comp.objects) {
                return Object.keys(comp.objects).map(innerId => ({
                  label: innerId,
                  kind: CompletionItemKind.EnumMember,
                  documentation: `Internal object of component "${use}": ${comp.objects![innerId].type}`
                }));
              }
            }
          }
        } else if ((obj.type === 'repeat' || obj.type === 'collection') && isIndexed) {
          let itemType = 'point';
          if (obj.type === 'repeat' && obj.item?.type) {
            itemType = obj.item.type;
          } else if (obj.type === 'collection') {
            if (obj.children && obj.children.length > 0) {
              const childId = obj.children[0];
              if (doc.objects?.[childId]) {
                itemType = doc.objects[childId].type;
              }
            }
          }
          if (OBJECT_ANCHORS[itemType]) {
            return OBJECT_ANCHORS[itemType];
          }
        }
      }

      const objectType = this.getObjectTypeById(code, objectId);
      if (objectType && OBJECT_ANCHORS[objectType]) {
        return OBJECT_ANCHORS[objectType];
      }
    }

    if (objectsIdx !== -1) {
      if (path.includes('on') || currentLine.trim().startsWith('on:')) {
        if (path.includes('point') || currentLine.trim().startsWith('point:')) {
          if (currentLine.trim().startsWith('at:')) {
            const allowedTypes = ['point'];
            const objects = this.getAllObjects(code).filter(o => allowedTypes.includes(o.type));
            return objects.map(o => ({
              label: o.id,
              kind: CompletionItemKind.Variable,
              detail: o.type
            }));
          }
          return ON_POINT_FIELDS;
        }
        if (path.includes('path') || path.includes('frame') || currentLine.trim().startsWith('path:') || currentLine.trim().startsWith('frame:')) {
          if (currentLine.trim().startsWith('path:')) {
            const allowedTypes = ['line', 'circle', 'ellipse', 'rect', 'arc', 'quadratic', 'cubic', 'path', 'polygon'];
            const objects = this.getAllObjects(code).filter(o => allowedTypes.includes(o.type));
            return objects.map(o => ({
              label: o.id,
              kind: CompletionItemKind.Variable,
              detail: o.type
            }));
          }
          return ON_PATH_FIELDS;
        }
        return ON_NAMESPACES;
      }

      if (path.includes('meta') || currentLine.trim().startsWith('meta:')) {
        return META_FIELDS;
      }

      // If we are directly under an object ID (e.g. objects -> tanah -> [here])
      if (objectsIdx === 1) {
        const objectId = path[0];
        
        // Find the type of this object by scanning the block
        let objectType: string | undefined;
        
        // Find the line index of the object ID
        let idLineIdx = -1;
        for(let i = position.line - 1; i >= 0; i--) {
            if (this.parseYamlKey(lines[i].trim()) === objectId) {
                idLineIdx = i;
                break;
            }
        }

        if (idLineIdx !== -1) {
            for (let j = idLineIdx + 1; j < position.line; j++) {
                const subLine = lines[j].trim();
                if (subLine.startsWith('type:')) {
                    objectType = subLine.split(':')[1].trim();
                    break;
                }
            }
        }

        if (currentLine.trim().startsWith('type:')) {
          return OBJECT_TYPES;
        }

        const fieldItems = getCompletionsForType(objectType);
        if (currentKey && /^\s*[^:#\s]+\s*:\s*$/.test(currentLine)
          && !fieldItems.some((item) => item.label === currentKey)) {
          const typoMatches = fieldItems.filter((item) => this.isAtMostOneEditAway(currentKey, item.label));
          if (typoMatches.length > 0) return typoMatches;
        }

        // Expression value context: fields that accept geometry function expressions
        const EXPRESSION_VALUE_KEYS_NESTED = ['at', 'from', 'to', 'center', 'through', 'value'];
        const onExpressionField = EXPRESSION_VALUE_KEYS_NESTED.some(k => currentLine.trim().startsWith(k + ':'));
        if (onExpressionField) {
          if (this.isIntersectionSelectorContext(currentLine)) {
            return INTERSECTION_SELECTORS;
          }
          return this.mergeCompletionItems(
            [...GEOMETRY_FUNCTIONS, ...MATH_FUNCTIONS, ...COLLECTION_FUNCTIONS, ...STRING_FUNCTIONS],
            this.getObjectReferenceCompletions(code),
          );
        }

        return fieldItems;
      }
      
      // If we are at the object ID level (objects -> [here])
      if (objectsIdx === 0) {
          return this.getObjectReferenceCompletions(code);
      }
    }

    // Inside 'constraints' block
    if (path.includes('constraints')) {
        return [
          { label: 'equal', kind: CompletionItemKind.Property },
          { label: 'perpendicular', kind: CompletionItemKind.Property },
          { label: 'parallel', kind: CompletionItemKind.Property },
          { label: 'align', kind: CompletionItemKind.Property },
          { label: 'tangent', kind: CompletionItemKind.Property },
        ];
    }

    // Expression value context: fields that accept geometry functions
    const EXPRESSION_VALUE_KEYS = ['at', 'from', 'to', 'center', 'through', 'value', 'left', 'right', 'top', 'bottom', 'centerX', 'centerY'];
    const derivedIdx = path.indexOf('derived');
    const onExpressionField = EXPRESSION_VALUE_KEYS.some(k => currentLine.trim().startsWith(k + ':'));
    if (onExpressionField || derivedIdx !== -1) {
      if (this.isIntersectionSelectorContext(currentLine)) {
        return INTERSECTION_SELECTORS;
      }
      return this.mergeCompletionItems(
        [...GEOMETRY_FUNCTIONS, ...MATH_FUNCTIONS, ...COLLECTION_FUNCTIONS, ...STRING_FUNCTIONS],
        this.getObjectReferenceCompletions(code),
      );
    }

    // Fallback: only keywords at root or unknown context
    return KEYWORDS;
  }
}
