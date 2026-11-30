import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { renderCompactionSummary, type CompactionSource } from './investigation-digest.js';

export interface CompactionRecord {
  reason: 'manual' | 'threshold' | 'overflow';
  tokensBefore: number;
  summaryChars: number;
  /** Always 0: the summary comes from run state, not a summarization request. */
  summaryModelCalls: number;
}

/**
 * Replace Pi's model-written compaction summary with one built from the
 * investigation state, so compaction adds no model request. If building it
 * fails, Pi's own compaction remains the fallback; if compaction itself fails,
 * Pi keeps the uncompacted context.
 */
export function createCompactionExtension(source: () => CompactionSource, onCompaction?: (record: CompactionRecord) => void): ExtensionFactory {
  return pi => {
    pi.on('session_before_compact', async event => {
      try {
        const summary = renderCompactionSummary(source());
        onCompaction?.({ reason: event.reason, tokensBefore: event.preparation.tokensBefore, summaryChars: summary.length, summaryModelCalls: 0 });
        return { compaction: {
          summary,
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          details: { source: 'worker-investigation-state' },
        } };
      } catch (error: any) {
        console.warn('[Agent] Deterministic compaction summary failed; using Pi compaction instead:', error?.message);
        return undefined;
      }
    });
    pi.on('session_compact_failed', async event => {
      console.warn(`[Agent] Context compaction failed (${event.reason}); the uncompacted context is kept.`);
    });
  };
}
