// Per-project blob-export tuning, persisted as a nullable JSON column
// (`BlobStorageIntegration.exportTuning`) and set via the DB directly for now
// (no UI/tRPC write path yet). Validated and resolved at job time.
//
// This is a client-safe file (no logger / server imports) so a future settings
// UI can reuse the schema for write-validation. The read-side resolver does NOT
// log — it returns a `warnings` array so the (server-side) caller can log
// without pulling a server logger into this module.
//
// Two overlapping feature sets share this module — extend, don't fork:
//   - LFE-10402: `rawPassthrough` — stream ClickHouse JSONEachRow bytes straight
//     to gzip → upload, skipping the per-row JS parse/enrich/serialize pipeline.
//     Only honored for JSONL exports of the observations / events tables.
//   - LFE-10394: upload tuning (`partSizeBytes` / `maxConcurrentParts` /
//     `maxPartAttempts`) + `skipEnrichment`.

import { z } from "zod";

// Bounds applied by the resolver (clamp) and the write schema (reject).
//
// NOTE on the original ranges — keep visible for orientation and future revert:
//   - maxConcurrentParts: env `LANGFUSE_S3_UPLOAD_MAX_CONCURRENT_PARTS` is 1–10
//     (default 3). Deliberately WIDENED to 1–32 here for per-project
//     experimentation. Restore `max: 10` to return to env parity.
//   - maxPartAttempts: env `LANGFUSE_S3_UPLOAD_MAX_PART_ATTEMPTS` is 1–10
//     (default 3). UNCHANGED.
//   - partSizeBytes: previously hardcoded to 100 MiB. S3 multipart limits are a
//     5 MiB minimum and 5 GiB maximum per part; we allow that full range.
export const BLOB_EXPORT_TUNING_BOUNDS = {
  partSizeBytes: { min: 5 * 1024 * 1024, max: 5 * 1024 * 1024 * 1024 },
  maxConcurrentParts: { min: 1, max: 32 },
  maxPartAttempts: { min: 1, max: 10 },
} as const;

// Default part size when the column does not specify one. Matches the value
// that was previously hardcoded in handleBlobStorageIntegrationProjectJob.ts.
export const DEFAULT_BLOB_EXPORT_PART_SIZE_BYTES = 100 * 1024 * 1024; // 100 MiB

// Write schema for a future settings UI / tRPC path. Out-of-range values are
// REJECTED here (unlike the read-side resolver, which clamps). Unknown keys are
// stripped (zod default, not `.strict()`) so a key written by a newer writer is
// harmless to an older validator.
export const BlobExportTuningSchema = z.object({
  rawPassthrough: z.boolean().optional(),
  partSizeBytes: z
    .number()
    .int()
    .min(BLOB_EXPORT_TUNING_BOUNDS.partSizeBytes.min)
    .max(BLOB_EXPORT_TUNING_BOUNDS.partSizeBytes.max)
    .optional(),
  maxConcurrentParts: z
    .number()
    .int()
    .min(BLOB_EXPORT_TUNING_BOUNDS.maxConcurrentParts.min)
    .max(BLOB_EXPORT_TUNING_BOUNDS.maxConcurrentParts.max)
    .optional(),
  maxPartAttempts: z
    .number()
    .int()
    .min(BLOB_EXPORT_TUNING_BOUNDS.maxPartAttempts.min)
    .max(BLOB_EXPORT_TUNING_BOUNDS.maxPartAttempts.max)
    .optional(),
  skipEnrichment: z.boolean().optional(),
});

export type BlobExportTuning = z.infer<typeof BlobExportTuningSchema>;

// Env/default values the resolver falls back to when a numeric field is absent
// or invalid.
export interface BlobExportTuningDefaults {
  partSizeBytes: number;
  maxConcurrentParts: number;
  maxPartAttempts: number;
}

export interface ResolvedBlobExportTuning {
  rawPassthrough: boolean;
  partSizeBytes: number;
  maxConcurrentParts: number;
  maxPartAttempts: number;
  skipEnrichment: boolean;
}

export interface ResolveBlobExportTuningResult {
  resolved: ResolvedBlobExportTuning;
  warnings: string[];
}

type Bound = { min: number; max: number };

function resolveNumber(
  field: string,
  value: unknown,
  bound: Bound,
  fallback: number,
  warnings: string[],
): number {
  if (value === undefined) return fallback; // absent → default, silent
  if (typeof value !== "number" || !Number.isFinite(value)) {
    warnings.push(
      `${field}: expected a finite number, got ${JSON.stringify(value)}; using default ${fallback}`,
    );
    return fallback;
  }
  const rounded = Math.round(value);
  const clamped = Math.min(bound.max, Math.max(bound.min, rounded));
  if (clamped !== value) {
    warnings.push(
      `${field}: ${value} out of range [${bound.min}, ${bound.max}]; clamped to ${clamped}`,
    );
  }
  return clamped;
}

function resolveBoolean(
  field: string,
  value: unknown,
  warnings: string[],
): boolean {
  if (value === undefined) return false; // absent → false, silent
  if (typeof value !== "boolean") {
    warnings.push(
      `${field}: expected a boolean, got ${JSON.stringify(value)}; using default false`,
    );
    return false;
  }
  return value;
}

/**
 * Read-side resolver for the `exportTuning` JSON column. Never throws.
 *
 * Semantics (see LFE-10394 grilling, extended for LFE-10402 rawPassthrough):
 *   - null / undefined / non-object  → all defaults (non-object is warned).
 *   - numeric field out of range      → CLAMPED to the bound (warned).
 *   - field of the wrong type / NaN   → default (warned).
 *   - absent field                    → default (silent).
 *
 * The caller is expected to log each returned warning.
 */
export function resolveBlobExportTuning(
  raw: unknown,
  defaults: BlobExportTuningDefaults,
): ResolveBlobExportTuningResult {
  const warnings: string[] = [];

  const fallback: ResolvedBlobExportTuning = {
    rawPassthrough: false,
    partSizeBytes: defaults.partSizeBytes,
    maxConcurrentParts: defaults.maxConcurrentParts,
    maxPartAttempts: defaults.maxPartAttempts,
    skipEnrichment: false,
  };

  if (raw === null || raw === undefined) {
    return { resolved: fallback, warnings };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push(
      `exportTuning: expected an object, got ${JSON.stringify(raw)}; using defaults`,
    );
    return { resolved: fallback, warnings };
  }

  const obj = raw as Record<string, unknown>;

  return {
    resolved: {
      rawPassthrough: resolveBoolean("rawPassthrough", obj.rawPassthrough, warnings),
      partSizeBytes: resolveNumber(
        "partSizeBytes",
        obj.partSizeBytes,
        BLOB_EXPORT_TUNING_BOUNDS.partSizeBytes,
        defaults.partSizeBytes,
        warnings,
      ),
      maxConcurrentParts: resolveNumber(
        "maxConcurrentParts",
        obj.maxConcurrentParts,
        BLOB_EXPORT_TUNING_BOUNDS.maxConcurrentParts,
        defaults.maxConcurrentParts,
        warnings,
      ),
      maxPartAttempts: resolveNumber(
        "maxPartAttempts",
        obj.maxPartAttempts,
        BLOB_EXPORT_TUNING_BOUNDS.maxPartAttempts,
        defaults.maxPartAttempts,
        warnings,
      ),
      skipEnrichment: resolveBoolean("skipEnrichment", obj.skipEnrichment, warnings),
    },
    warnings,
  };
}
