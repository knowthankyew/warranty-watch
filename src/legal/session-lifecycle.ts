import { analyzeWarrantyText } from './parser';
import { LegalAnalysisResult } from './types';
import { terminateOcrWorker } from './ocr';
import { TelemetryManager } from './telemetry';

export interface RunWarrantyAnalysisParams {
  inputText: string;
  productType: string;
  selectedState: string;
  telemetryInstance: TelemetryManager;
}

export function runWarrantyAnalysisSession({
  inputText,
  productType,
  selectedState,
  telemetryInstance,
}: RunWarrantyAnalysisParams): LegalAnalysisResult | null {
  if (!inputText.trim()) return null;

  const span = telemetryInstance.startSpan('analyze_warranty', {
    product_type: productType,
    state: selectedState,
    char_count: inputText.length,
  });
  telemetryInstance.recordAuditEvent(
    'document_ingested',
    `Ingested warranty document (${inputText.length} chars)`,
    { product_type: productType, state: selectedState }
  );

  const result = analyzeWarrantyText(inputText, productType, selectedState);
  telemetryInstance.recordAuditEvent(
    'rules_evaluated',
    `Evaluated warranty against Magnuson-Moss and ${result.lemonLawInfo.stateName} lemon laws`,
    {
      warranty_type: result.warrantyType,
      protection_score: result.protectionScore,
      redflag_count: result.redFlags.length,
      is_compliant: result.magnusonMossCompliance.isCompliant,
    }
  );
  span.end('OK', {
    warranty_type: result.warrantyType,
    protection_score: result.protectionScore,
    redflag_count: result.redFlags.length,
    is_compliant: result.magnusonMossCompliance.isCompliant,
  });

  return result;
}

export interface BurnWarrantyAppResult {
  complete: boolean;
  failures: string[];
}

export interface BurnWarrantyAppParams {
  telemetryInstance: TelemetryManager;
  clearHandoff: () => void;
  onStateCleared?: () => void;
}

export async function burnWarrantyAppSession({
  telemetryInstance,
  clearHandoff,
  onStateCleared,
}: BurnWarrantyAppParams): Promise<BurnWarrantyAppResult> {
  const failures: string[] = [];
  const recordFailure = (label: string, err: unknown) => {
    const detail = err instanceof Error ? err.message : String(err);
    failures.push(`${label}: ${detail}`);
  };

  const cleanupPromises: Promise<unknown>[] = [
    terminateOcrWorker().catch((err) => recordFailure('OCR worker termination', err)),
  ];
  telemetryInstance.burn();
  clearHandoff();

  try {
    const runtimeGlobal = globalThis as unknown as {
      localStorage?: Storage;
      sessionStorage?: Storage;
      caches?: CacheStorage;
      indexedDB?: IDBFactory;
    };

    try {
      runtimeGlobal.localStorage?.clear();
    } catch (err) {
      recordFailure('localStorage.clear', err);
    }

    try {
      runtimeGlobal.sessionStorage?.clear();
    } catch (err) {
      recordFailure('sessionStorage.clear', err);
    }

    if (runtimeGlobal.caches && typeof runtimeGlobal.caches.keys === 'function') {
      cleanupPromises.push(
        runtimeGlobal.caches
          .keys()
          .then(async (keys) => {
            const results = await Promise.allSettled(keys.map((k) => runtimeGlobal.caches!.delete(k)));
            results.forEach((res, idx) => {
              if (res.status === 'rejected') {
                recordFailure(`Cache delete (${keys[idx]})`, res.reason);
              } else if (res.value === false) {
                recordFailure(`Cache delete (${keys[idx]})`, 'cache entry was not removed');
              }
            });
          })
          .catch((err) => recordFailure('caches.keys', err))
      );
    }

    if (runtimeGlobal.indexedDB && typeof runtimeGlobal.indexedDB.deleteDatabase === 'function') {
      const idb = runtimeGlobal.indexedDB;
      const deleteDbByName = (name: string) =>
        new Promise<void>((resolve, reject) => {
          try {
            const req = idb.deleteDatabase(name);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error || new Error(`Failed to delete database ${name}`));
            req.onblocked = () => reject(new Error(`IndexedDB delete blocked for ${name}`));
          } catch (err) {
            reject(err);
          }
        });

      const deleteDbs = async (names: string[]) => {
        const results = await Promise.allSettled(names.map((name) => deleteDbByName(name)));
        results.forEach((res, idx) => {
          if (res.status === 'rejected') {
            recordFailure(`IndexedDB (${names[idx]})`, res.reason);
          }
        });
      };

      if (typeof idb.databases === 'function') {
        cleanupPromises.push(
          idb
            .databases()
            .then(async (dbs) => {
              const names = dbs
                .map((db) => db.name)
                .filter((name): name is string => typeof name === 'string' && name.length > 0);
              await deleteDbs(names);
            })
            .catch((err) => recordFailure('indexedDB.databases', err))
        );
      } else {
        const knownDbs = ['warranty-watch', 'warranty-watch-storage', 'keyval-store'];
        cleanupPromises.push(deleteDbs(knownDbs));
      }
    }

    if (cleanupPromises.length > 0) {
      await Promise.allSettled(cleanupPromises);
    }
  } finally {
    onStateCleared?.();
  }

  return {
    complete: failures.length === 0,
    failures,
  };
}
