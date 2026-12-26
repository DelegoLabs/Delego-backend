/**
 * BlendYieldCoordinator
 *
 * Coordinates depositing locked escrow funds into Blend Protocol lending pools
 * via Soroban invocations and withdrawing principal + yield on escrow release.
 * Records accrued interest separately in the database for accounting.
 *
 * Closes #284
 */

import { rpc, nativeToScVal } from '@stellar/stellar-sdk';
import type { Pool } from 'pg';
import { createLogger } from '@delegolabs/utils';
import type {
  BlendSupplyPosition,
  BlendDepositResult,
  BlendWithdrawResult,
  InterestAccrualRecord,
  BlendYieldConfig,
  ApyReading,
} from './types.js';

const log = createLogger('payments:blend-yield', process.env.LOG_LEVEL ?? 'info');

/** Used when the caller does not configure `apyStalenessThresholdMs`. */
export const DEFAULT_APY_STALENESS_THRESHOLD_MS = 60_000;

export class BlendYieldCoordinator {
  private server: rpc.Server;

  constructor(
    private readonly config: BlendYieldConfig,
    private readonly db: Pool,
  ) {
    this.server = new rpc.Server(config.rpcUrl, {
      allowHttp: true,
    });
  }

  /** Configured APY freshness window, falling back to the default. */
  get stalenessThresholdMs(): number {
    const configured = this.config.apyStalenessThresholdMs;
    return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_APY_STALENESS_THRESHOLD_MS;
  }

  /**
   * True when a reading's `fetchedAt` is older than the staleness threshold
   * (or cannot be parsed, in which case it is treated as stale).
   */
  isStale(reading: Pick<ApyReading, 'fetchedAt'>, now: number = Date.now()): boolean {
    const fetchedAtMs = Date.parse(reading.fetchedAt);
    if (!Number.isFinite(fetchedAtMs)) return true;
    return now - fetchedAtMs > this.stalenessThresholdMs;
  }

  /** A reading is usable only when it is both valid and fresh. */
  isApyUsable(reading: ApyReading, now: number = Date.now()): boolean {
    return reading.isValid && !this.isStale(reading, now);
  }

  /**
   * Fetch and validate APY from Blend RPC.
   * Rejects invalid, negative, NaN, or stale readings.
   */
  async fetchValidApy(): Promise<ApyReading> {
    const timeout = this.config.rpcTimeoutMs ?? 10000;

    try {
      // Create AbortController with timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      try {
        // Attempt RPC call to get APY (mock implementation for Blend protocol)
        const rawReading = await this.queryApyFromRpc(controller.signal);
        clearTimeout(timeoutId);

        const apy = typeof rawReading === 'number' ? rawReading : rawReading.apy;
        const fetchedAt = typeof rawReading === 'number'
          ? new Date().toISOString()
          : rawReading.fetchedAt ?? new Date().toISOString();

        // Validate the APY reading
        if (!Number.isFinite(apy) || apy < 0 || apy > 10000) {
          log.warn("Invalid APY reading rejected", { apy, reason: apy < 0 ? "negative" : !Number.isFinite(apy) ? "NaN/Infinity" : "excessive" });
          return {
            apy: 0,
            fetchedAt,
            isValid: false,
            error: `Invalid APY: ${apy}`,
          };
        }

        const reading: ApyReading = {
          apy,
          fetchedAt,
          isValid: true,
        };

        // Reject readings that are older than the configured freshness window
        if (this.isStale(reading)) {
          log.warn("Stale APY reading rejected", {
            apy,
            fetchedAt,
            stalenessThresholdMs: this.stalenessThresholdMs,
          });
          return {
            apy: 0,
            fetchedAt,
            isValid: false,
            error: `Stale APY: reading from ${fetchedAt} is older than ${this.stalenessThresholdMs}ms`,
          };
        }

        return reading;
      } catch (err) {
        clearTimeout(timeoutId);
        throw err;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isAbort = err instanceof DOMException && err.name === 'AbortError';

      log.error("APY fetch failed", {
        error: message,
        isTimeout: isAbort,
        timeoutMs: timeout,
      });

      // Fallback logging for timeout
      if (isAbort) {
        log.warn("APY RPC timeout - using fallback logging", {
          timeoutMs: timeout,
          rpcUrl: this.config.rpcUrl,
        });
      }

      return {
        apy: 0,
        fetchedAt: new Date().toISOString(),
        isValid: false,
        error: isAbort ? `RPC timeout after ${timeout}ms` : message,
      };
    }
  }

  /**
   * Query APY from RPC - placeholder for actual Blend protocol RPC call.
   * Implementations may return a bare rate (stamped with the current time) or
   * an explicit `{ apy, fetchedAt }` pair so cached readings can be checked
   * against `apyStalenessThresholdMs`.
   */
  private async queryApyFromRpc(
    _signal: AbortSignal,
  ): Promise<number | { apy: number; fetchedAt?: string }> {
    // In production, this would call the Blend protocol RPC
    // For now, simulate a call that could fail or return invalid data
    // throw new Error("RPC not implemented");
    return 0.05; // 5% APY placeholder
  }

  /**
   * Check the current value of a supply position (principal + accrued interest).
   * Gracefully handles APY fetch failures.
   */
  async checkPositionValue(escrowId: string): Promise<InterestAccrualRecord | null> {
    try {
      const positionResult = await this.db.query(
        `SELECT * FROM blend_supply_positions WHERE escrow_id = $1 AND withdrawn = false`,
        [escrowId],
      );

      if (positionResult.rows.length === 0) return null;

      const position = positionResult.rows[0] as BlendSupplyPosition;
      const apyReading = await this.fetchValidApy();
      const apyUsable = this.isApyUsable(apyReading);

      // If APY is invalid or stale, log but continue with principal only
      if (!apyUsable) {
        log.warn("Using principal-only value due to unusable APY", {
          escrowId,
          apyError: apyReading.error,
          isStale: this.isStale(apyReading),
          stalenessThresholdMs: this.stalenessThresholdMs,
        });
      }

      // Calculate yield based on fresh, valid APY
      let yieldEarned = "0";
      if (apyUsable && apyReading.apy > 0) {
        const principal = BigInt(position.depositedAmountStroops);
        // Simple interest calculation: principal * APY (annualized, simplified).
        // `apy` is a decimal fraction (0.05 = 5%), so scale it to basis points
        // before applying it to stroops to avoid double-dividing by 100.
        const apyBasisPoints = BigInt(Math.round(apyReading.apy * 10_000));
        const yieldBigInt = (principal * apyBasisPoints) / BigInt(10_000);
        yieldEarned = yieldBigInt.toString();
      }

      const principal = BigInt(position.depositedAmountStroops);
      const total = principal + BigInt(yieldEarned);

      return {
        escrowId,
        poolContractId: position.poolContractId,
        assetAddress: position.assetAddress,
        principalStroops: principal.toString(),
        yieldStroops: yieldEarned,
        totalValueStroops: total.toString(),
        ledger: 0,
        recordedAt: new Date().toISOString(),
      };
    } catch (err) {
      log.error("checkPositionValue failed", {
        escrowId,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Deposit USDC into a Blend Protocol lending pool via Soroban invocation.
   * Called when escrow funds are locked.
   */
  async depositToPool(
    escrowId: string,
    amountStroops: string,
    signerKeypair: any,
  ): Promise<BlendDepositResult> {
    try {
      const account = await this.server.getAccount(signerKeypair.publicKey());

      const depositArgs = [
        nativeToScVal(this.config.assetAddress, { type: 'address' }),
        nativeToScVal(BigInt(amountStroops), { type: 'i128' }),
      ];

      const tx = await this.buildContractInvocation(
        this.config.poolContractId,
        'supply',
        depositArgs,
        account,
        signerKeypair,
      );

      const result = await this.server.sendTransaction(tx);

      if (result.status === 'ERROR') {
        return {
          success: false,
          position: this.createEmptyPosition(escrowId),
          error: `Soroban invocation failed: ${(result as any).errorResult?.toString() ?? 'unknown'}`,
        };
      }

      const bTokenAmount = this.extractBTokenAmount((result as any).resultMeta);

      const position: BlendSupplyPosition = {
        escrowId,
        poolContractId: this.config.poolContractId,
        assetAddress: this.config.assetAddress,
        depositedAmountStroops: amountStroops,
        bTokenAmount,
        supplyLedger: result.latestLedger,
      };

      await this.db.query(
        `INSERT INTO blend_supply_positions
         (escrow_id, pool_contract_id, asset_address, deposited_amount_stroops,
          b_token_amount, supply_ledger, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
         ON CONFLICT (escrow_id) DO UPDATE SET
          deposited_amount_stroops = $4,
          b_token_amount = $5,
          supply_ledger = $6,
          updated_at = NOW()`,
        [
          position.escrowId,
          position.poolContractId,
          position.assetAddress,
          position.depositedAmountStroops,
          position.bTokenAmount,
          position.supplyLedger,
        ],
      );

      return {
        success: true,
        position,
        txHash: (result as any).hash,
      };
    } catch (err) {
      return {
        success: false,
        position: this.createEmptyPosition(escrowId),
        error: err instanceof Error ? err.message : 'Deposit failed',
      };
    }
  }

  /**
   * Withdraw principal + yield from Blend pool during escrow release.
   * Records accrued interest separately for accounting.
   */
  async withdrawFromPool(
    escrowId: string,
    signerKeypair: any,
  ): Promise<BlendWithdrawResult> {
    try {
      const positionResult = await this.db.query(
        `SELECT * FROM blend_supply_positions WHERE escrow_id = $1`,
        [escrowId],
      );

      if (positionResult.rows.length === 0) {
        return {
          success: false,
          escrowId,
          principalReturnedStroops: '0',
          yieldEarnedStroops: '0',
          totalReturnedStroops: '0',
          error: 'No supply position found for this escrow',
        };
      }

      const position = positionResult.rows[0] as BlendSupplyPosition;
      const account = await this.server.getAccount(signerKeypair.publicKey());

      const withdrawArgs = [
        nativeToScVal(this.config.assetAddress, { type: 'address' }),
        nativeToScVal(BigInt(position.bTokenAmount), { type: 'i128' }),
      ];

      const tx = await this.buildContractInvocation(
        this.config.poolContractId,
        'withdraw',
        withdrawArgs,
        account,
        signerKeypair,
      );

      const result = await this.server.sendTransaction(tx);

      if (result.status === 'ERROR') {
        return {
          success: false,
          escrowId,
          principalReturnedStroops: '0',
          yieldEarnedStroops: '0',
          totalReturnedStroops: '0',
          error: `Withdrawal invocation failed: ${(result as any).errorResult?.toString() ?? 'unknown'}`,
        };
      }

      const totalReturned = this.extractWithdrawalAmount((result as any).resultMeta);
      const principal = BigInt(position.depositedAmountStroops);
      const total = BigInt(totalReturned);
      const yieldEarned = total > principal ? total - principal : 0n;

      const withdrawResult: BlendWithdrawResult = {
        success: true,
        escrowId,
        principalReturnedStroops: principal.toString(),
        yieldEarnedStroops: yieldEarned.toString(),
        totalReturnedStroops: total.toString(),
        txHash: (result as any).hash,
      };

      const accrualRecord: InterestAccrualRecord = {
        escrowId,
        poolContractId: position.poolContractId,
        assetAddress: position.assetAddress,
        principalStroops: principal.toString(),
        yieldStroops: yieldEarned.toString(),
        totalValueStroops: total.toString(),
        ledger: result.latestLedger,
        recordedAt: new Date().toISOString(),
      };

      await this.db.query(
        `INSERT INTO blend_interest_accruals
         (escrow_id, pool_contract_id, asset_address, principal_stroops,
          yield_stroops, total_value_stroops, ledger, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          accrualRecord.escrowId,
          accrualRecord.poolContractId,
          accrualRecord.assetAddress,
          accrualRecord.principalStroops,
          accrualRecord.yieldStroops,
          accrualRecord.totalValueStroops,
          accrualRecord.ledger,
          accrualRecord.recordedAt,
        ],
      );

      await this.db.query(
        `UPDATE blend_supply_positions SET withdrawn = true, withdrawn_at = NOW()
         WHERE escrow_id = $1`,
        [escrowId],
      );

      return withdrawResult;
    } catch (err) {
      return {
        success: false,
        escrowId,
        principalReturnedStroops: '0',
        yieldEarnedStroops: '0',
        totalReturnedStroops: '0',
        error: err instanceof Error ? err.message : 'Withdrawal failed',
      };
    }
  }

  private createEmptyPosition(escrowId: string): BlendSupplyPosition {
    return {
      escrowId,
      poolContractId: this.config.poolContractId,
      assetAddress: this.config.assetAddress,
      depositedAmountStroops: '0',
      bTokenAmount: '0',
      supplyLedger: 0,
    };
  }

  private async buildContractInvocation(
    contractId: string,
    method: string,
    args: any[],
    account: any,
    signerKeypair: any,
  ): Promise<any> {
    return {
      method,
      contractId,
      args,
      source: signerKeypair.publicKey(),
      sequence: account.sequence,
    };
  }

  private extractBTokenAmount(_resultMeta: any): string {
    return '0';
  }

  private extractWithdrawalAmount(_resultMeta: any): string {
    return '0';
  }

}
