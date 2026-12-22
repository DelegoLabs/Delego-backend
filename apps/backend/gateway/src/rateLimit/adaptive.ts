import os from 'os';
import type { Request, Response, NextFunction } from 'express';

export interface LoadStatus {
  cpuPercent: number;
  memoryPercent: number;
  isOverloaded: boolean;
}

export interface LoadHysteresisThresholds {
  /** CPU utilisation at which the limiter enters overloaded state. */
  cpuEnterPercent: number;
  /** CPU utilisation must fall below this to leave overloaded state. */
  cpuExitPercent: number;
  /** Memory utilisation at which the limiter enters overloaded state. */
  memoryEnterPercent: number;
  /** Memory utilisation must fall below this to leave overloaded state. */
  memoryExitPercent: number;
}

export const DEFAULT_HYSTERESIS_THRESHOLDS: LoadHysteresisThresholds = {
  cpuEnterPercent: 80,
  cpuExitPercent: 70,
  memoryEnterPercent: 80,
  memoryExitPercent: 70,
};

let hysteresisThresholds: LoadHysteresisThresholds = {
  ...DEFAULT_HYSTERESIS_THRESHOLDS,
};

let currentStatus: LoadStatus = {
  cpuPercent: 0,
  memoryPercent: 0,
  isOverloaded: false,
};

let samplingInterval: ReturnType<typeof setInterval> | null = null;
let lastCpus = os.cpus();

function calculateCpuPercent(startCpus: os.CpuInfo[], endCpus: os.CpuInfo[]): number {
  let totalIdle = 0;
  let totalTick = 0;

  for (let i = 0; i < startCpus.length; i++) {
    const start = startCpus[i]?.times;
    const end = endCpus[i]?.times;
    
    if (!start || !end) continue;

    const idle = end.idle - start.idle;
    const total = 
      (end.user - start.user) +
      (end.nice - start.nice) +
      (end.sys - start.sys) +
      (end.irq - start.irq) +
      idle;

    totalIdle += idle;
    totalTick += total;
  }

  if (totalTick === 0) return 0;
  return 100 - (100 * totalIdle / totalTick);
}

/**
 * Applies enter/exit hysteresis so the overload flag can only flip after the
 * observed load crosses the corresponding outer threshold. Without this, load
 * hovering around 80% causes the middleware to flap between shedding and
 * accepting low-priority traffic on every sample.
 */
export function evaluateOverloadStatus(
  cpuPercent: number,
  memoryPercent: number,
  wasOverloaded: boolean,
  thresholds: LoadHysteresisThresholds = hysteresisThresholds
): boolean {
  if (wasOverloaded) {
    return (
      cpuPercent >= thresholds.cpuExitPercent ||
      memoryPercent >= thresholds.memoryExitPercent
    );
  }
  return (
    cpuPercent >= thresholds.cpuEnterPercent ||
    memoryPercent >= thresholds.memoryEnterPercent
  );
}

/** Override the hysteresis thresholds (partial updates merge with current values). */
export function configureLoadHysteresis(
  thresholds: Partial<LoadHysteresisThresholds>
): void {
  hysteresisThresholds = { ...hysteresisThresholds, ...thresholds };
}

export function startMetricsSampling(
  intervalMs = 5000,
  thresholds?: Partial<LoadHysteresisThresholds>
) {
  if (thresholds) {
    configureLoadHysteresis(thresholds);
  }

  if (samplingInterval) {
    clearInterval(samplingInterval);
  }

  lastCpus = os.cpus();

  samplingInterval = setInterval(() => {
    const currentCpus = os.cpus();
    const cpuPercent = calculateCpuPercent(lastCpus, currentCpus);
    lastCpus = currentCpus;

    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const memoryPercent = ((totalMem - freeMem) / totalMem) * 100;

    const isOverloaded = evaluateOverloadStatus(
      cpuPercent,
      memoryPercent,
      currentStatus.isOverloaded
    );

    currentStatus = {
      cpuPercent,
      memoryPercent,
      isOverloaded,
    };
  }, intervalMs);
  
  samplingInterval.unref();
}

export function stopMetricsSampling() {
  if (samplingInterval) {
    clearInterval(samplingInterval);
    samplingInterval = null;
  }
}

/** Shutdown-friendly alias for clearing the sampling timer. */
export function stop(): void {
  stopMetricsSampling();
}

export function getLoadStatus(): LoadStatus {
  return currentStatus;
}

export function adaptiveRateLimitingMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    // Determine if it is a low-priority background endpoint
    // We will assume any request with 'x-priority': 'low' or matching '/background/' is low priority
    // if the task isn't specific
    const isLowPriority = req.headers['x-priority'] === 'low' || req.path.includes('/background/');
    
    if (currentStatus.isOverloaded && isLowPriority) {
      res.status(503).json({
        error: 'Service Unavailable',
        message: 'System is currently overloaded. Low priority requests are dropped.',
      });
      return;
    }
    
    next();
  };
}
