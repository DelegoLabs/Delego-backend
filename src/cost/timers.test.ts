import { describe, it, expect, vi, afterEach } from 'vitest';
import { BillingIngestionService } from './billing/ingestion';
import { CostOptimizationEngine, createDefaultConfig } from './index';

describe('cost timer lifecycle', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('BillingIngestionService.stop clears the tracked interval', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const service = new BillingIngestionService({
      providers: {},
      tags: { requiredTags: [] },
    } as any);

    await service.schedulePeriodicIngestion(1);
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);

    service.stop();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect((service as any).ingestionInterval).toBeNull();
  });

  it('CostOptimizationEngine.stop clears every scheduled interval', async () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const engine = new CostOptimizationEngine({
      ...createDefaultConfig(),
      features: {
        billingIngestion: true,
        rightsizing: false,
        scheduling: true,
        anomalyDetection: false,
        budgetAlerts: false,
        tagCompliance: false,
      },
    });

    await engine.start();
    const scheduled = setIntervalSpy.mock.calls.length;
    expect(scheduled).toBe(2);

    engine.stop();
    expect(clearIntervalSpy).toHaveBeenCalledTimes(scheduled);
    expect((engine as any).intervals).toEqual([]);
  });
});
