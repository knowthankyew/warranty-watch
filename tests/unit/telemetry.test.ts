import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TelemetryManager } from '../../src/legal/telemetry';
import { terminateOcrWorker, performClientSideOCR } from '../../src/legal/ocr';
import { SAMPLE_WARRANTIES } from '../../src/legal/sampleWarranties';
import { generateDisputeLetter } from '../../src/legal/disputeLetter';
import { runWarrantyAnalysisSession } from '../../src/legal/session-lifecycle';
import { runTelemetryInFreshRealm, runAppBurnInFreshRealm } from './realm-worker.mjs';

const mockTerminate = vi.fn().mockResolvedValue(undefined);
const mockRecognize = vi.fn();

vi.mock('tesseract.js', () => ({
  createWorker: vi.fn(async () => ({
    recognize: mockRecognize,
    terminate: mockTerminate,
  })),
}));

describe('WarrantyWatch TelemetryManager & Privacy Invariants', () => {
  let tm: TelemetryManager;

  beforeEach(() => {
    tm = new TelemetryManager({
      mode: 'memory_only',
      otlpEndpoint: null,
      burnEnabled: true,
      allowRawPayloads: false,
      auditDurable: false,
      networkEgress: 'deny',
    });
  });

  it('initializes in memory_only mode with zero network egress', async () => {
    // Exercise zero-argument default TelemetryManager (no beforeEach config echo)
    const defaultTm = new TelemetryManager();
    const report = defaultTm.getPrivacyAuditReport();
    expect(report.telemetryMode).toBe('memory_only');
    expect(report.networkEgress).toBe('deny');
    expect(report.otlpEndpoint).toBeNull();
    expect(report.isLocalOnlyHonest).toBe(true);
    expect(report.activeSpanCount).toBe(0);

    // Stub fetch, XMLHttpRequest, and navigator.sendBeacon to fail closed on any outbound call
    const fetchSpy = vi.fn(() => {
      throw new Error('Unauthorized fetch during consumer warranty analysis');
    });
    const xhrSpy = vi.fn(function () {
      throw new Error('Unauthorized XMLHttpRequest during consumer warranty analysis');
    });
    const sendBeaconSpy = vi.fn(() => {
      throw new Error('Unauthorized sendBeacon during consumer warranty analysis');
    });

    const origFetch = globalThis.fetch;
    const origXHR = (globalThis as Record<string, unknown>).XMLHttpRequest;
    const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const hadNav = typeof globalThis.navigator !== 'undefined';
    const origSendBeacon = hadNav ? globalThis.navigator.sendBeacon : undefined;

    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('XMLHttpRequest', xhrSpy);
    if (hadNav) {
      Object.defineProperty(globalThis.navigator, 'sendBeacon', {
        value: sendBeaconSpy,
        configurable: true,
        writable: true,
      });
    } else {
      vi.stubGlobal('navigator', { sendBeacon: sendBeaconSpy });
    }

    try {
      mockRecognize.mockResolvedValueOnce({ data: { text: SAMPLE_WARRANTIES[0].text } });
      const ocrText = await performClientSideOCR(new Blob(['warranty-doc'], { type: 'image/png' }));
      expect(ocrText).toBe(SAMPLE_WARRANTIES[0].text);

      const analysis = runWarrantyAnalysisSession({
        inputText: ocrText,
        productType: 'Consumer Electronics',
        selectedState: 'CA',
        telemetryInstance: defaultTm,
      });
      expect(analysis).not.toBeNull();
      expect(analysis!.redFlags.length).toBeGreaterThan(0);

      const letter = generateDisputeLetter(
        {
          consumerName: 'Morgan Davis',
          consumerAddress: '789 Oak Ave, San Francisco, CA 94102',
          consumerPhoneEmail: 'morgan@example.com',
          companyName: 'Apex Electronics Inc',
          companyAddress: '100 Silicon Way, San Jose, CA 95110',
          productNameModel: 'Apex ProBook 15',
          purchaseDate: '2026-06-01',
          serialNumber: 'APX-123',
          purchasePrice: '$1,499.00',
          stateCode: 'CA',
          defectDescription: 'Hardware fault',
          repairHistory: 'Denied due to sticker',
          demandedRemedy: 'Free Repair Under Warranty',
        },
        analysis!
      );
      expect(letter).toContain('15 U.S.C. § 2301');

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(xhrSpy).not.toHaveBeenCalled();
      expect(sendBeaconSpy).not.toHaveBeenCalled();
      expect(defaultTm.getMemorySpans().some((s) => s.name === 'analyze_warranty')).toBe(true);
    } finally {
      if (origFetch !== undefined) {
        vi.stubGlobal('fetch', origFetch);
      } else {
        delete (globalThis as Record<string, unknown>).fetch;
      }
      if (origXHR !== undefined) {
        vi.stubGlobal('XMLHttpRequest', origXHR);
      } else {
        delete (globalThis as Record<string, unknown>).XMLHttpRequest;
      }
      if (hadNav) {
        if (origSendBeacon !== undefined) {
          Object.defineProperty(globalThis.navigator, 'sendBeacon', {
            value: origSendBeacon,
            configurable: true,
            writable: true,
          });
        } else {
          delete (globalThis.navigator as unknown as Record<string, unknown>).sendBeacon;
        }
      } else if (origNavigatorDesc) {
        Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('records spans in MemoryExporter and calculates duration', () => {
    const span = tm.startSpan('analyze_warranty', { product_type: 'Consumer Electronics' });
    span.end('OK', { duration_ms: 14 });

    const spans = tm.getMemorySpans();
    expect(spans).toHaveLength(1);
    expect(spans[0].name).toBe('analyze_warranty');
    expect(spans[0].status).toBe('OK');
    expect(spans[0].attributes.product_type).toBe('Consumer Electronics');
  });

  it('strictly redacts any attribute not registered in the safe allowlist', () => {
    const span = tm.startSpan('parse_warranty', {
      product_type: 'Automotive Vehicle',
      serial_number: 'SN-9988223311',
      purchaser_name: 'Bob Jones',
      purchase_price: '$34,000',
      warranty_text: 'Manufacturer strictly disclaims all implied warranties of merchantability',
      matchedText: 'short 40 char snippet of warranty text',
      protection_score: 45,
      warranty_type: 'Limited',
    });
    span.end('OK');

    const spans = tm.getMemorySpans();
    expect(spans).toHaveLength(1);
    const attrs = spans[0].attributes;

    // Allowlisted keys pass through
    expect(attrs.product_type).toBe('Automotive Vehicle');
    expect(attrs.protection_score).toBe(45);
    expect(attrs.warranty_type).toBe('Limited');

    // Non-allowlisted keys are strictly redacted by default without retaining key names
    expect('serial_number' in attrs).toBe(false);
    expect('purchaser_name' in attrs).toBe(false);
    expect('purchase_price' in attrs).toBe(false);
    expect('warranty_text' in attrs).toBe(false);
    expect('matchedText' in attrs).toBe(false);
    expect(attrs['[REDACTED_KEY]']).toBe('[REDACTED_BY_DEFAULT_ALLOWLIST]');
  });

  it('purges all in-memory spans and session audit logs upon burn()', async () => {
    await runTelemetryInFreshRealm(`
      const { TelemetryManager: IsolatedTelemetryManager } = telemetryMod;
      const isolatedTm = new IsolatedTelemetryManager({
        mode: 'memory_only',
        otlpEndpoint: null,
        burnEnabled: true,
        allowRawPayloads: false,
        auditDurable: false,
        networkEgress: 'deny',
      });

      const span = isolatedTm.startSpan('parse_warranty_card', { product_type: 'Home Appliance' });
      span.end('OK');

      isolatedTm.recordAuditEvent('document_ingested', 'Ingested warranty card', { state: 'CA' });

      assert.equal(isolatedTm.getMemorySpans().length, 1);
      assert.equal(isolatedTm.getAuditLog().length, 1);

      // Invoke Burn Local Data
      isolatedTm.burn();

      assert.equal(isolatedTm.getMemorySpans().length, 0);
      assert.equal(isolatedTm.getAuditLog().length, 0);

      // Subsequent span attempts remain permanently no-op within this burned JS realm
      const spanAfterBurn = isolatedTm.startSpan('post_burn_op', { count: 1 });
      spanAfterBurn.end('OK');
      assert.equal(isolatedTm.getMemorySpans().length, 0);
    `);

    // Exercise production app-level burn workflow in an isolated worker realm so hard-burn does not taint sibling tests
    await runAppBurnInFreshRealm(`
      let handoffCleared = 0;
      let localCleared = 0;
      let sessionCleared = 0;
      const deletedCaches = [];
      const deletedDbs = [];

      globalThis.localStorage = { clear: () => { localCleared += 1; } };
      globalThis.sessionStorage = { clear: () => { sessionCleared += 1; } };
      globalThis.caches = {
        keys: async () => ['ww-cache-v1'],
        delete: async (k) => { deletedCaches.push(k); return true; },
      };
      globalThis.indexedDB = {
        databases: async () => [{ name: 'warranty-watch' }],
        deleteDatabase: (name) => {
          deletedDbs.push(name);
          const req = {};
          queueMicrotask(() => { if (typeof req.onsuccess === 'function') req.onsuccess(); });
          return req;
        },
      };

      const { runWarrantyAnalysisSession: runSession, burnWarrantyAppSession: burnSession } = lifecycleMod;
      const { TelemetryManager: IsolatedTM } = telemetryMod;
      const { SAMPLE_WARRANTIES: SAMPLES } = samplesMod;

      const appTm = new IsolatedTM();
      const appAnalysis = runSession({
        inputText: SAMPLES[0].text,
        productType: 'Consumer Electronics',
        selectedState: 'CA',
        telemetryInstance: appTm,
      });
      assert.ok(appAnalysis);
      assert.ok(appTm.getMemorySpans().length > 0);
      assert.ok(appTm.getAuditLog().length > 0);

      let appState = { analysisResult: appAnalysis, inputText: SAMPLES[0].text, activeTab: 'redflags' };

      const burnRes = await burnSession({
        telemetryInstance: appTm,
        clearHandoff: () => { handoffCleared += 1; },
        onStateCleared: () => { appState = { analysisResult: null, inputText: '', activeTab: 'overview' }; },
      });

      assert.equal(burnRes.complete, true);
      assert.deepEqual(burnRes.failures, []);
      assert.equal(handoffCleared, 1);
      assert.equal(localCleared, 1);
      assert.equal(sessionCleared, 1);
      assert.deepEqual(deletedCaches, ['ww-cache-v1']);
      assert.deepEqual(deletedDbs, ['warranty-watch']);
      assert.equal(appState.analysisResult, null);
      assert.equal(appState.inputText, '');
      assert.equal(appState.activeTab, 'overview');
      assert.equal(appTm.getMemorySpans().length, 0);
      assert.equal(appTm.getAuditLog().length, 0);

      const postBurnSpan = appTm.startSpan('post_app_burn', { state: 'CA' });
      postBurnSpan.end('OK');
      assert.equal(appTm.getMemorySpans().length, 0);
    `);

    // IndexedDB onblocked must NOT prevent onStateCleared from wiping UI state
    await runAppBurnInFreshRealm(`
      globalThis.localStorage = { clear: () => {} };
      globalThis.sessionStorage = { clear: () => {} };
      globalThis.indexedDB = {
        databases: async () => [{ name: 'warranty-watch' }],
        deleteDatabase: () => {
          const req = {};
          queueMicrotask(() => { if (typeof req.onblocked === 'function') req.onblocked(); });
          return req;
        },
      };
      const { burnWarrantyAppSession: burnSession } = lifecycleMod;
      const { TelemetryManager: IsolatedTM } = telemetryMod;
      let cleared = false;
      let appState = { analysisResult: { score: 42 }, inputText: 'secret warranty' };
      const burnRes = await burnSession({
        telemetryInstance: new IsolatedTM(),
        clearHandoff: () => {},
        onStateCleared: () => {
          cleared = true;
          appState = { analysisResult: null, inputText: '' };
        },
      });
      assert.equal(cleared, true);
      assert.equal(appState.analysisResult, null);
      assert.equal(appState.inputText, '');
      assert.equal(burnRes.complete, false);
      assert.ok(burnRes.failures.some((f) => f.includes('blocked')));
    `);

    // IndexedDB databases() rejection must NOT prevent onStateCleared from wiping UI state
    await runAppBurnInFreshRealm(`
      globalThis.localStorage = { clear: () => {} };
      globalThis.sessionStorage = { clear: () => {} };
      globalThis.indexedDB = {
        databases: () => Promise.reject(new Error('SecurityError')),
        deleteDatabase: () => ({}),
      };
      const { burnWarrantyAppSession: burnSession } = lifecycleMod;
      const { TelemetryManager: IsolatedTM } = telemetryMod;
      let cleared = false;
      const burnRes = await burnSession({
        telemetryInstance: new IsolatedTM(),
        clearHandoff: () => {},
        onStateCleared: () => { cleared = true; },
      });
      assert.equal(cleared, true);
      assert.equal(burnRes.complete, false);
      assert.ok(burnRes.failures.length > 0);
    `);
  });

  it('generates downloadable session audit JSON', () => {
    tm.recordAuditEvent('document_ingested', 'Warranty document loaded', { state: 'CA' });
    tm.recordAuditEvent('rules_evaluated', 'Evaluated Magnuson-Moss rules', { is_compliant: true });

    const jsonStr = tm.downloadSessionAuditJson();
    const parsed = JSON.parse(jsonStr);

    expect(parsed.service).toBe('warranty-watch');
    expect(parsed.eventCount).toBe(2);
    expect(parsed.events[0].action).toBe('document_ingested');
    expect(parsed.events[1].action).toBe('rules_evaluated');
    expect(parsed.events[1].details.is_compliant).toBe(true);
  });

  it('honestly reports observability status when OTLP is active', () => {
    tm.updateConfig({
      mode: 'otlp',
      otlpEndpoint: 'https://otel.consumer-protection.internal/v1/traces',
      networkEgress: 'allow_otlp',
    });

    const report = tm.getPrivacyAuditReport();
    expect(report.telemetryMode).toBe('otlp');
    expect(report.otlpEndpoint).toBe('https://otel.consumer-protection.internal/v1/traces');
    expect(report.isLocalOnlyHonest).toBe(false);
  });

  it('provides single source of truth for consumer privacy claims', () => {
    // 1. Consumer defaults
    const consumerClaims = tm.getPrivacyClaims();
    expect(consumerClaims.isLocalOnlyHonest).toBe(true);
    expect(consumerClaims.isEnterpriseBuild).toBe(false);
    expect(consumerClaims.badgeLabel).toBe('Zero Warranty Data Network • Memory-Only');
    expect(consumerClaims.dropzoneNotice).toContain('100% Client-Side Local Execution');
    expect(consumerClaims.disclaimerExecutionText).toContain('100% locally');
    expect(consumerClaims.footerTitle).toContain('100% Local Air-Gapped');

    // 2. Enterprise mode escalation
    tm.updateConfig({
      mode: 'otlp',
      otlpEndpoint: 'https://collector.corp.internal:4318/v1/traces',
      networkEgress: 'allow_otlp',
    });

    const enterpriseClaims = tm.getPrivacyClaims();
    expect(enterpriseClaims.isLocalOnlyHonest).toBe(false);
    expect(enterpriseClaims.isEnterpriseBuild).toBe(true);
    expect(enterpriseClaims.badgeLabel).toBe('OTLP Active (otlp)');
    expect(enterpriseClaims.appTitleSuffix).toBe(' (Enterprise Build)');
    expect(enterpriseClaims.dropzoneNotice).not.toContain('Zero Network');
    expect(enterpriseClaims.disclaimerExecutionText).not.toContain('zero remote network transmission');
    expect(enterpriseClaims.footerTitle).not.toContain('Air-Gapped');
  });

  it('terminates OCR workers safely without throwing errors', async () => {
    await expect(terminateOcrWorker()).resolves.toBeUndefined();

    let resolveRecognize: ((val: unknown) => void) | undefined;
    let notifyRecognizeCalled!: () => void;
    const recognizeStarted = new Promise<void>((resolve) => {
      notifyRecognizeCalled = resolve;
    });

    mockRecognize.mockImplementationOnce(() => {
      notifyRecognizeCalled();
      return new Promise((resolve) => {
        resolveRecognize = resolve;
      });
    });

    const dummyBlob = new Blob(['sample-image'], { type: 'image/png' });
    const ocrPromise = performClientSideOCR(dummyBlob);

    // Deterministically wait until recognition has started in-flight
    await recognizeStarted;

    await terminateOcrWorker();
    if (resolveRecognize) {
      resolveRecognize({ data: { text: 'should-be-purged' } });
    }

    await expect(ocrPromise).rejects.toThrow('OCR operation aborted due to memory purge.');
    expect(mockTerminate).toHaveBeenCalled();
  });

  it('wires App analyze, preset, state-change, and burn handlers through session-lifecycle', async () => {
    vi.resetModules();
    const stateSetters: Array<(val: unknown) => void> = [];
    let stateIdx = 0;

    vi.doMock('react', async () => {
      const actual = await vi.importActual<typeof import('react')>('react');
      return {
        ...actual,
        useState: (initial: unknown) => {
          const idx = stateIdx++;
          const setter = vi.fn((val: unknown) => {
            void idx;
            void val;
          });
          stateSetters.push(setter);
          return [typeof initial === 'function' ? (initial as () => unknown)() : initial, setter];
        },
        useEffect: vi.fn(),
        useRef: (initial: unknown) => ({ current: initial }),
      };
    });

    vi.doMock('@knowthankyew/privacy-telemetry/react', () => ({
      useKTYHandoff: () => ({
        payload: null,
        isHandoffActive: false,
        clearHandoff: vi.fn(),
      }),
    }));

    const lifecycleMod = await import('../../src/legal/session-lifecycle');
    const runSpy = vi.spyOn(lifecycleMod, 'runWarrantyAnalysisSession');
    const burnSpy = vi.spyOn(lifecycleMod, 'burnWarrantyAppSession').mockResolvedValue({
      complete: false,
      failures: ['IndexedDB delete blocked for warranty-watch'],
    });
    const { App } = await import('../../src/App');
    const { Header } = await import('../../src/components/Header');
    const { WarrantyInput } = await import('../../src/components/WarrantyInput');

    const tree = App() as { props?: { children?: unknown }; type?: unknown };
    const collectProps = (node: unknown, targetType: unknown): Array<Record<string, unknown>> => {
      if (!node || typeof node !== 'object') return [];
      const el = node as { type?: unknown; props?: { children?: unknown } & Record<string, unknown> };
      const out: Array<Record<string, unknown>> = [];
      if (el.type === targetType && el.props) out.push(el.props);
      const children = el.props?.children;
      if (Array.isArray(children)) {
        for (const child of children) out.push(...collectProps(child, targetType));
      } else if (children) {
        out.push(...collectProps(children, targetType));
      }
      return out;
    };

    const headerProps = collectProps(tree, Header)[0] as {
      onSelectSample: (s: (typeof SAMPLE_WARRANTIES)[number]) => void;
      onBurnData: () => Promise<void>;
    };
    const inputProps = collectProps(tree, WarrantyInput)[0] as {
      onAnalyze: () => void;
      setSelectedState: (st: string) => void;
    };

    expect(headerProps).toBeDefined();
    expect(inputProps).toBeDefined();

    inputProps.onAnalyze();
    expect(runSpy).toHaveBeenCalledTimes(1);

    headerProps.onSelectSample(SAMPLE_WARRANTIES[0]);
    expect(runSpy).toHaveBeenCalledTimes(2);

    inputProps.setSelectedState('NY');
    expect(runSpy).toHaveBeenCalledTimes(3);

    await headerProps.onBurnData();
    expect(burnSpy).toHaveBeenCalledTimes(1);
    const warningCallSeen = stateSetters.some((setter) =>
      (setter as ReturnType<typeof vi.fn>).mock.calls.some(
        (args) => typeof args[0] === 'string' && args[0].includes('Burn incomplete')
      )
    );
    expect(warningCallSeen).toBe(true);

    vi.doUnmock('react');
    vi.doUnmock('@knowthankyew/privacy-telemetry/react');
    vi.restoreAllMocks();
  });
});
