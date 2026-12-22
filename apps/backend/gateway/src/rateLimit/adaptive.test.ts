import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import os from "os";
import { 
  startMetricsSampling, 
  stopMetricsSampling, 
  stop,
  getLoadStatus,
  evaluateOverloadStatus,
  configureLoadHysteresis,
  DEFAULT_HYSTERESIS_THRESHOLDS,
  adaptiveRateLimitingMiddleware 
} from "./adaptive.js";
import type { Request, Response, NextFunction } from "express";

describe("Adaptive Rate Limiting", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    stopMetricsSampling();
    configureLoadHysteresis(DEFAULT_HYSTERESIS_THRESHOLDS);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("samples system metrics and correctly updates status", () => {
    // Mock os.cpus() and os.totalmem(), os.freemem()
    const cpusMock = vi.spyOn(os, "cpus");
    const totalmemMock = vi.spyOn(os, "totalmem").mockReturnValue(1000);
    const freememMock = vi.spyOn(os, "freemem").mockReturnValue(100); // 90% used

    const mockCpuInfo1 = [{
      model: "Intel", speed: 2000,
      times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 }
    }] as os.CpuInfo[];

    const mockCpuInfo2 = [{
      model: "Intel", speed: 2000,
      times: { user: 200, nice: 0, sys: 200, idle: 800, irq: 0 } // 200 total active ticks added, 0 idle ticks added -> 100% CPU
    }] as os.CpuInfo[];

    cpusMock.mockReturnValueOnce(mockCpuInfo1).mockReturnValue(mockCpuInfo2);

    startMetricsSampling(5000);
    
    // initially not overloaded (because values haven't updated)
    let status = getLoadStatus();
    expect(status.cpuPercent).toBe(0);

    // fast forward 5 seconds
    vi.advanceTimersByTime(5000);

    status = getLoadStatus();
    expect(status.memoryPercent).toBe(90);
    expect(status.cpuPercent).toBe(100);
    expect(status.isOverloaded).toBe(true);
  });

  it("middleware blocks low priority requests when overloaded", () => {
    // force overloaded
    const totalmemMock = vi.spyOn(os, "totalmem").mockReturnValue(1000);
    const freememMock = vi.spyOn(os, "freemem").mockReturnValue(100); // 90% used
    
    // Start it
    startMetricsSampling(5000);
    vi.advanceTimersByTime(5000); // trigger overload
    
    const req = {
      headers: { 'x-priority': 'low' },
      path: '/some-endpoint'
    } as unknown as Request;
    
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    } as unknown as Response;
    
    const next = vi.fn() as NextFunction;
    
    const middleware = adaptiveRateLimitingMiddleware();
    middleware(req, res, next);
    
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Service Unavailable' }));
    expect(next).not.toHaveBeenCalled();
  });

  it("middleware allows high priority requests when overloaded", () => {
    const totalmemMock = vi.spyOn(os, "totalmem").mockReturnValue(1000);
    const freememMock = vi.spyOn(os, "freemem").mockReturnValue(100); // 90% used
    
    startMetricsSampling(5000);
    vi.advanceTimersByTime(5000);
    
    const req = {
      headers: {},
      path: '/important-endpoint'
    } as unknown as Request;
    
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    } as unknown as Response;
    
    const next = vi.fn() as NextFunction;
    
    const middleware = adaptiveRateLimitingMiddleware();
    middleware(req, res, next);
    
    expect(next).toHaveBeenCalled();
  });

  it("middleware allows low priority requests when not overloaded", () => {
    const totalmemMock = vi.spyOn(os, "totalmem").mockReturnValue(1000);
    const freememMock = vi.spyOn(os, "freemem").mockReturnValue(900); // 10% used
    const cpusMock = vi.spyOn(os, "cpus").mockReturnValue([
      { model: "Intel", speed: 2000, times: { user: 100, nice: 0, sys: 100, idle: 8000, irq: 0 } }
    ] as os.CpuInfo[]);

    startMetricsSampling(5000);
    vi.advanceTimersByTime(5000);
    
    const req = {
      headers: { 'x-priority': 'low' },
      path: '/background/sync'
    } as unknown as Request;
    
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    } as unknown as Response;
    
    const next = vi.fn() as NextFunction;
    
    const middleware = adaptiveRateLimitingMiddleware();
    middleware(req, res, next);
    
    expect(next).toHaveBeenCalled();
  });

  it("evaluates separate enter and exit thresholds", () => {
    const thresholds = {
      cpuEnterPercent: 80,
      cpuExitPercent: 60,
      memoryEnterPercent: 85,
      memoryExitPercent: 65,
    };

    expect(evaluateOverloadStatus(79, 0, false, thresholds)).toBe(false);
    expect(evaluateOverloadStatus(80, 0, false, thresholds)).toBe(true);
    expect(evaluateOverloadStatus(0, 84, false, thresholds)).toBe(false);
    expect(evaluateOverloadStatus(0, 85, false, thresholds)).toBe(true);

    // Between exit and enter thresholds the previous latch is preserved.
    expect(evaluateOverloadStatus(70, 0, true, thresholds)).toBe(true);
    expect(evaluateOverloadStatus(0, 75, true, thresholds)).toBe(true);
    expect(evaluateOverloadStatus(59, 64, true, thresholds)).toBe(false);
    expect(evaluateOverloadStatus(59, 65, true, thresholds)).toBe(true);
  });

  it("latches overloaded state until both metrics fall below exit thresholds", () => {
    vi.spyOn(os, "cpus").mockReturnValue([
      { model: "Intel", speed: 2000, times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }
    ] as os.CpuInfo[]);
    vi.spyOn(os, "totalmem").mockReturnValue(100);
    let usedPercent = 90;
    vi.spyOn(os, "freemem").mockImplementation(() => 100 - usedPercent);

    startMetricsSampling(1000, {
      cpuEnterPercent: 80,
      cpuExitPercent: 60,
      memoryEnterPercent: 80,
      memoryExitPercent: 60,
    });

    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().memoryPercent).toBe(90);
    expect(getLoadStatus().isOverloaded).toBe(true);

    // Drops below the enter threshold but still above the exit threshold.
    usedPercent = 70;
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(true);

    usedPercent = 50;
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(false);
  });

  it("does not oscillate when load hovers between exit and enter thresholds", () => {
    vi.spyOn(os, "cpus").mockReturnValue([
      { model: "Intel", speed: 2000, times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }
    ] as os.CpuInfo[]);
    vi.spyOn(os, "totalmem").mockReturnValue(100);
    let usedPercent = 85;
    vi.spyOn(os, "freemem").mockImplementation(() => 100 - usedPercent);

    startMetricsSampling(1000, DEFAULT_HYSTERESIS_THRESHOLDS);

    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(true);

    // 75% is below the 80% enter threshold but above the 70% exit threshold.
    usedPercent = 75;
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(true);

    usedPercent = 65;
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(false);

    // Rising back to 75% must not re-enter overload immediately.
    usedPercent = 75;
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().isOverloaded).toBe(false);
  });

  it("stop() clears the sampling interval and prevents further measurements", () => {
    const cpusMock = vi.spyOn(os, "cpus").mockReturnValue([
      { model: "Intel", speed: 2000, times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }
    ] as os.CpuInfo[]);
    vi.spyOn(os, "totalmem").mockReturnValue(100);
    let usedPercent = 10;
    vi.spyOn(os, "freemem").mockImplementation(() => 100 - usedPercent);

    startMetricsSampling(1000);
    vi.advanceTimersByTime(1000);
    expect(getLoadStatus().memoryPercent).toBe(10);
    expect(getLoadStatus().isOverloaded).toBe(false);

    const callsBeforeStop = cpusMock.mock.calls.length;
    usedPercent = 95;
    stop();

    vi.advanceTimersByTime(5000);

    expect(cpusMock.mock.calls.length).toBe(callsBeforeStop);
    expect(getLoadStatus().memoryPercent).toBe(10);
    expect(getLoadStatus().isOverloaded).toBe(false);
  });
});
