import type { Range } from './protocol';

export interface AnalysisWorkPlan {
  /** The semantic fallback remains whole-document until core exposes increments. */
  strategy: 'full-document-semantic-fallback';
  changedRange: Range | null;
  totalLineCount: number;
  changedLineCount: number;
  inspectedLineCount: number;
  inspectedCodeUnits: number;
  changedLineBudget: number;
  withinChangedLineBudget: boolean;
  fallbackReason: 'initial-analysis' | 'core-semantic-dependencies';
}

function changedLineRange(previousCode: string | undefined, code: string): Range | null {
  if (previousCode === undefined) return null;
  const previousLines = previousCode.split('\n');
  const currentLines = code.split('\n');
  let first = 0;
  while (first < previousLines.length
    && first < currentLines.length
    && previousLines[first] === currentLines[first]) first += 1;

  if (first === previousLines.length && first === currentLines.length) return null;

  let previousLast = previousLines.length - 1;
  let currentLast = currentLines.length - 1;
  while (previousLast >= first
    && currentLast >= first
    && previousLines[previousLast] === currentLines[currentLast]) {
    previousLast -= 1;
    currentLast -= 1;
  }
  const endLine = Math.max(first, currentLast);
  return {
    start: { line: first, character: 0 },
    end: { line: endLine, character: currentLines[endLine]?.length ?? 0 },
  };
}

export function getAnalysisWorkPlan(
  previousCode: string | undefined,
  code: string,
  changedLineBudget = 200,
): AnalysisWorkPlan {
  const totalLineCount = code.split('\n').length;
  const changedRange = changedLineRange(previousCode, code);
  const changedLineCount = changedRange
    ? changedRange.end.line - changedRange.start.line + 1
    : previousCode === undefined ? totalLineCount : 0;

  return {
    strategy: 'full-document-semantic-fallback',
    changedRange,
    totalLineCount,
    changedLineCount,
    inspectedLineCount: totalLineCount,
    inspectedCodeUnits: code.length,
    changedLineBudget,
    withinChangedLineBudget: changedLineCount <= changedLineBudget,
    fallbackReason: previousCode === undefined
      ? 'initial-analysis'
      : 'core-semantic-dependencies',
  };
}

