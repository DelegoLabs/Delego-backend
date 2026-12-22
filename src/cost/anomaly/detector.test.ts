import { AnomalyDetector } from './detector';
import type { CostSample, AnomalyAlert } from '../types';

describe('AnomalyDetector', () => {
  const makeSamples = (values: number[], startTs = 1_700_000_000_000): CostSample[] =>
    values.map((cost, idx) => ({
      timestamp: startTs + idx * 60_000,
      cost,
      service: 'api-gateway',
      tenantId: 'tenant-1',
    }));

  it('flags a clear cost spike above the baseline window', () => {
    const detector = new AnomalyDetector({
      baselineWindowSize: 5,
      zScoreThreshold: 3,
      minDeltaUsd: 1,
    });

    const baseline = makeSamples([10, 10.5, 9.8, 10.2, 10.1]);
    baseline.forEach((s) => detector.record(s));

    const spike: CostSample = {
      timestamp: 1_700_000_000_000 + 5 * 60_000,
      cost: 50,
      service: 'api-gateway',
      tenantId: 'tenant-1',
    };

    const alert: AnomalyAlert | null = detector.record(spike);
    expect(alert).not.toBeNull();
    expect(alert?.observedCost).toBe(50);
    expect(alert?.severity).toBeDefined();
  });

  it('does not trigger during baseline warm-up (insufficient samples)', () => {
    const detector = new AnomalyDetector({
      baselineWindowSize: 5,
      zScoreThreshold: 2,
      minDeltaUsd: 1,
    });

    const early = makeSamples([10, 100, 10]);
    const alerts = early.map((s) => detector.record(s));
    expect(alerts.every((a) => a === null)).toBe(true);
  });

  it('guards against false positives when variance is zero and delta is tiny', () => {
    const detector = new AnomalyDetector({
      baselineWindowSize: 5,
      zScoreThreshold: 2,
      minDeltaUsd: 5,
    });

    makeSamples([10, 10, 10, 10, 10]).forEach((s) => detector.record(s));

    const tinyBump: CostSample = {
      timestamp: 1_700_000_000_000 + 5 * 60_000,
      cost: 10.5,
      service: 'api-gateway',
      tenantId: 'tenant-1',
    };

    expect(detector.record(tinyBump)).toBeNull();
  });

  it('keeps baseline sliding so old spikes roll out of the window', () => {
    const detector = new AnomalyDetector({
      baselineWindowSize: 3,
      zScoreThreshold: 2.5,
      minDeltaUsd: 2,
    });

    makeSamples([10, 10, 10, 10, 10, 10]).forEach((s) => detector.record(s));
    expect(
      detector.record({
        timestamp: 1_700_000_000_000 + 6 * 60_000,
        cost: 10,
        service: 'api-gateway',
        tenantId: 'tenant-1',
      }),
    ).toBeNull();
  });
});
