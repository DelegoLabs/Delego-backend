import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FraudCheckService } from './fraudCheckService.js';
import { FraudCheckResult } from '../models/FraudCheckResult.js';
import { FraudCase } from '../models/FraudCase.js';
import { FraudEventLog } from '../models/FraudEventLog.js';
import { ruleEngine } from '../ruleEngine.js';

vi.mock('../models/FraudCheckResult.js', () => ({
  FraudCheckResult: {
    create: vi.fn(),
    findOne: vi.fn(),
  },
}));

vi.mock('../models/FraudCase.js', () => ({
  FraudCase: {
    create: vi.fn(),
  },
}));

vi.mock('../models/FraudEventLog.js', () => ({
  FraudEventLog: {
    create: vi.fn(),
  },
}));

vi.mock('../ruleEngine.js', () => ({
  ruleEngine: {
    loadRules: vi.fn().mockResolvedValue(undefined),
    evaluateRules: vi.fn().mockResolvedValue({
      scoreImpact: 0,
      rulesTriggered: [],
    }),
  },
}));

vi.mock('../mlScorer.js', () => ({
  mlScorer: {
    calculateScore: vi.fn().mockResolvedValue({ score: 15, factors: [] }),
    getRiskLevel: vi.fn().mockReturnValue('low'),
    getRecommendation: vi.fn().mockReturnValue('approve'),
    getVersion: vi.fn().mockReturnValue('1.0.0'),
  },
}));

vi.mock('../featureStore.js', () => ({
  FeatureStore: vi.fn().mockImplementation(() => ({
    getCustomerVelocity: vi.fn().mockResolvedValue({ transactionCount: 0, totalAmount: 0 }),
    getIPVelocity: vi.fn().mockResolvedValue({ distinctCustomers: 1 }),
    getEmailVelocity: vi.fn().mockResolvedValue({ distinctAccounts: 1 }),
    getDeviceHistory: vi.fn().mockResolvedValue({ isFlagged: false, totalTransactions: 0 }),
    getRegionFraudRate: vi.fn().mockResolvedValue(0.01),
    storeTransactionFeature: vi.fn().mockResolvedValue(undefined),
    storeDeviceFingerprint: vi.fn().mockResolvedValue(undefined),
    storeRegionFraudData: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('@delegolabs/utils', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const sampleRequest = {
  transactionId: 'tx-123',
  customerId: 'cust-1',
  amount: '100.00',
  currency: 'USD',
  ipAddress: '127.0.0.1',
  email: 'user@example.com',
  deviceFingerprint: 'fp-abc',
  billingAddress: { country: 'US' },
  shippingAddress: { country: 'US' },
  metadata: { merchantId: 'm-1', cardLast4: '4242', deviceType: 'desktop', browser: 'Chrome', os: 'Windows' },
};

describe('FraudCheckService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(FraudCheckResult.create).mockResolvedValue({} as any);
    vi.mocked(FraudCase.create).mockResolvedValue({} as any);
    vi.mocked(FraudEventLog.create).mockResolvedValue({} as any);
    vi.mocked(FraudCheckResult.findOne).mockResolvedValue({ transactionId: 'tx-123', score: 15 } as any);
    vi.mocked(ruleEngine.loadRules).mockResolvedValue(undefined);
    vi.mocked(ruleEngine.evaluateRules).mockResolvedValue({ scoreImpact: 0, rulesTriggered: [] } as any);
  });

  it('should instantiate with injected dependencies', () => {
    const service = new FraudCheckService();
    expect(service).toBeDefined();
  });

  it('should delegate checkTransaction and return the computed result', async () => {
    const service = new FraudCheckService();
    const result = await service.checkTransaction(sampleRequest as any);

    expect(result).toBeDefined();
    expect(result.transactionId).toBe('tx-123');
    expect(typeof result.score).toBe('number');
    expect(FraudCheckResult.create).toHaveBeenCalledTimes(1);
  });

  it('should persist check results via saveCheckResult', async () => {
    const service = new FraudCheckService() as any;
    await expect(
      service.saveCheckResult(sampleRequest, {
        transactionId: 'tx-123',
        score: 20,
        riskLevel: 'low',
        factors: [],
        rulesTriggered: [],
        recommendation: 'approve',
        modelVersion: '1.0.0',
        scoredAt: new Date().toISOString(),
        reviewRequired: false,
      })
    ).resolves.not.toThrow();

    expect(FraudCheckResult.create).toHaveBeenCalledWith(
      expect.objectContaining({ transactionId: 'tx-123', score: 20, recommendation: 'approve' })
    );
  });

  it('should log fraud events via logFraudEvent', async () => {
    const service = new FraudCheckService() as any;
    await expect(
      service.logFraudEvent('transaction_flagged', sampleRequest, { score: 85 })
    ).resolves.not.toThrow();

    expect(FraudEventLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: 'transaction_flagged',
        transactionId: 'tx-123',
        customerId: 'cust-1',
        severity: 'error',
      })
    );
  });

  it('should retrieve a stored check result via getCheckResult', async () => {
    const service = new FraudCheckService();
    const result = await service.getCheckResult('tx-123');

    expect(result).toEqual({ transactionId: 'tx-123', score: 15 });
    expect(FraudCheckResult.findOne).toHaveBeenCalledWith({ where: { transactionId: 'tx-123' } });
  });

  it('should release resources on close', async () => {
    const service = new FraudCheckService();
    await expect(service.close()).resolves.not.toThrow();
  });
});
