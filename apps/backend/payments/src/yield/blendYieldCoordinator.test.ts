import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BlendYieldCoordinator } from './blendYieldCoordinator';
import type { BlendYieldConfig } from './types';

const mockConfig: BlendYieldConfig = {
  poolContractId: 'CBLEND_POOL_TEST',
  assetAddress: 'CDHZFOHGBAL3PO6Y4KQP7QKQ6Z5JYUTZK5LONWHFJHHFOHOHFQ',
  rpcUrl: 'https://rpc-futurenet.stellar.org',
  networkPassphrase: 'Test SDF Future Network ; October 2022',
  rpcTimeoutMs: 5000,
  apyStalenessThresholdMs: 60000,
};

const mockDb = {
  query: vi.fn().mockResolvedValue({ rows: [] }),
} as any;

describe('BlendYieldCoordinator', () => {
  it('creates empty position on deposit failure', async () => {
    const coord = new BlendYieldCoordinator(mockConfig, mockDb);
    const result = await coord.depositToPool('esc-1', '1000000', { publicKey: () => 'GTEST' });
    expect(result.success).toBe(false);
    expect(result.position.escrowId).toBe('esc-1');
  });

  it('returns error when no position found for withdrawal', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    const coord = new BlendYieldCoordinator(mockConfig, mockDb);
    const result = await coord.withdrawFromPool('esc-2', { publicKey: () => 'GTEST' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('No supply position');
  });

  it('returns null for checkPositionValue with no position', async () => {
    mockDb.query.mockResolvedValueOnce({ rows: [] });
    const coord = new BlendYieldCoordinator(mockConfig, mockDb);
    const value = await coord.checkPositionValue('esc-3');
    expect(value).toBeNull();
  });

  describe('fetchValidApy', () => {
    it('rejects negative APY readings', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      // Mock to return negative
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue(-0.05);
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
      expect(reading.error).toContain('Invalid APY');
    });

    it('rejects NaN APY readings', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue(NaN);
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
    });

    it('rejects Infinity APY readings', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue(Infinity);
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
    });

    it('rejects excessively high APY readings', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue(15000);
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
    });

    it('accepts valid positive APY readings', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue(0.05);
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(true);
      expect(reading.apy).toBe(0.05);
    });

    it('fails gracefully on RPC timeout', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockImplementation(() => 
        new Promise((_, reject) => setTimeout(() => reject(new DOMException('timeout', 'AbortError')), 1))
      );
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
      expect(reading.error).toContain('timeout');
    });

    it('fails gracefully on RPC error', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockRejectedValue(new Error('RPC error'));
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
      expect(reading.error).toContain('RPC error');
    });

    it('accepts a reading inside the staleness threshold', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue({
        apy: 0.05,
        fetchedAt: new Date(Date.now() - 30_000).toISOString(),
      });
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(true);
      expect(reading.apy).toBe(0.05);
    });

    it('rejects a reading older than the staleness threshold', async () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue({
        apy: 0.05,
        fetchedAt: new Date(Date.now() - 120_000).toISOString(),
      });
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
      expect(reading.apy).toBe(0);
      expect(reading.error).toContain('Stale APY');
    });

    it('honours a custom staleness threshold', async () => {
      const coord = new BlendYieldCoordinator(
        { ...mockConfig, apyStalenessThresholdMs: 1_000 },
        mockDb,
      );
      vi.spyOn(coord as any, 'queryApyFromRpc').mockResolvedValue({
        apy: 0.05,
        fetchedAt: new Date(Date.now() - 5_000).toISOString(),
      });
      const reading = await (coord as any).fetchValidApy();
      expect(reading.isValid).toBe(false);
      expect(reading.error).toContain('Stale APY');
    });

    it('falls back to the default threshold when unset', () => {
      const coord = new BlendYieldCoordinator(
        { ...mockConfig, apyStalenessThresholdMs: undefined },
        mockDb,
      );
      expect(coord.stalenessThresholdMs).toBe(60_000);
    });
  });

  describe('staleness helpers', () => {
    it('treats a future or now timestamp as fresh', () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      expect(coord.isStale({ fetchedAt: new Date().toISOString() })).toBe(false);
    });

    it('treats an unparseable timestamp as stale', () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      expect(coord.isStale({ fetchedAt: 'not-a-date' })).toBe(true);
    });

    it('requires both validity and freshness to be usable', () => {
      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      const now = Date.now();
      expect(coord.isApyUsable({ apy: 0.05, fetchedAt: new Date(now).toISOString(), isValid: true }, now)).toBe(true);
      expect(coord.isApyUsable({ apy: 0.05, fetchedAt: new Date(now).toISOString(), isValid: false }, now)).toBe(false);
      expect(coord.isApyUsable({ apy: 0.05, fetchedAt: new Date(now - 600_000).toISOString(), isValid: true }, now)).toBe(false);
    });

    it('falls back to principal when the APY reading is stale', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [{
          escrowId: 'esc-4',
          poolContractId: 'CBLEND_POOL_TEST',
          assetAddress: 'CDHZFOHGBAL3PO6Y4KQP7QKQ6Z5JYUTZK5LONWHFJHHFOHOHFQ',
          depositedAmountStroops: '100000000',
          bTokenAmount: '100000000',
          supplyLedger: 100,
          withdrawn: false,
        }],
      });

      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'fetchValidApy').mockResolvedValue({
        apy: 0.05,
        fetchedAt: new Date(Date.now() - 600_000).toISOString(),
        isValid: true,
      });

      const value = await coord.checkPositionValue('esc-4');
      expect(value).not.toBeNull();
      expect(value?.yieldStroops).toBe('0');
      expect(value?.principalStroops).toBe('100000000');
    });
  });

  describe('checkPositionValue with invalid APY', () => {
    it('uses principal only when APY is invalid', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [{
          escrowId: 'esc-1',
          poolContractId: 'CBLEND_POOL_TEST',
          assetAddress: 'CDHZFOHGBAL3PO6Y4KQP7QKQ6Z5JYUTZK5LONWHFJHHFOHOHFQ',
          depositedAmountStroops: '1000000',
          bTokenAmount: '1000000',
          supplyLedger: 100,
          withdrawn: false,
        }],
      });

      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'fetchValidApy').mockResolvedValue({
        apy: 0,
        fetchedAt: new Date().toISOString(),
        isValid: false,
        error: 'timeout',
      });

      const value = await coord.checkPositionValue('esc-1');
      expect(value).not.toBeNull();
      expect(value?.yieldStroops).toBe('0');
      expect(value?.principalStroops).toBe('1000000');
    });

    it('calculates yield when APY is valid', async () => {
      mockDb.query.mockResolvedValueOnce({
        rows: [{
          escrowId: 'esc-2',
          poolContractId: 'CBLEND_POOL_TEST',
          assetAddress: 'CDHZFOHGBAL3PO6Y4KQP7QKQ6Z5JYUTZK5LONWHFJHHFOHOHFQ',
          depositedAmountStroops: '100000000', // 1000 XLM
          bTokenAmount: '100000000',
          supplyLedger: 100,
          withdrawn: false,
        }],
      });

      const coord = new BlendYieldCoordinator(mockConfig, mockDb);
      vi.spyOn(coord as any, 'fetchValidApy').mockResolvedValue({
        apy: 0.05, // 5% APY
        fetchedAt: new Date().toISOString(),
        isValid: true,
      });

      const value = await coord.checkPositionValue('esc-2');
      expect(value).not.toBeNull();
      expect(value?.yieldStroops).toBe('5000000'); // 5% of 100000000 stroops
    });
  });
});
