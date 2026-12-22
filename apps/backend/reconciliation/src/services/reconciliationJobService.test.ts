import { describe, it, expect, vi, beforeEach } from "vitest";

const { jobModel, recordModel, reportModel, auditModel } = vi.hoisted(() => ({
  jobModel: {
    create: vi.fn(),
    findByPk: vi.fn(),
    findAll: vi.fn(),
  },
  recordModel: {
    findAll: vi.fn(),
  },
  reportModel: {
    create: vi.fn(),
  },
  auditModel: {
    create: vi.fn(),
  },
}));

vi.mock("../models/ReconciliationJob.js", () => ({ ReconciliationJob: jobModel }));
vi.mock("../models/ReconciliationRecord.js", () => ({ ReconciliationRecord: recordModel }));
vi.mock("../models/ReconciliationReport.js", () => ({ ReconciliationReport: reportModel }));
vi.mock("../models/AuditLog.js", () => ({ AuditLog: auditModel }));
vi.mock("../db.js", () => ({
  sequelize: { literal: (v: string) => v },
}));
vi.mock("@delegolabs/utils", () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  addDecimalStrings: (a: string, b: string) => (Number(a) + Number(b)).toString(),
}));

import { ReconciliationJobService } from "./reconciliationJobService.js";

describe("ReconciliationJobService", () => {
  let service: ReconciliationJobService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ReconciliationJobService();
  });

  it("createJob maps request fields and persists pending job", async () => {
    const created = { id: "job-1", status: "pending" };
    jobModel.create.mockResolvedValue(created);
    auditModel.create.mockResolvedValue({});

    const job = await service.createJob({
      type: "daily",
      startDate: "2024-01-01",
      endDate: "2024-01-31",
      accounts: ["acc-1"],
    });

    expect(job).toBe(created);
    expect(jobModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "daily",
        status: "pending",
        startDate: "2024-01-01",
        endDate: "2024-01-31",
        accounts: ["acc-1"],
        totalRecords: 0,
        matchedRecords: 0,
        discrepancies: 0,
        startedAt: expect.any(Date),
      })
    );
    expect(auditModel.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: "job_created", jobId: "job-1" })
    );
  });

  it("getJob and listJobs use model queries", async () => {
    jobModel.findByPk.mockResolvedValue({ id: "job-1" });
    jobModel.findAll.mockResolvedValue([{ id: "job-1" }]);

    await expect(service.getJob("job-1")).resolves.toEqual({ id: "job-1" });
    await expect(service.listJobs({ type: "daily", status: "pending", limit: 10, offset: 5 })).resolves.toHaveLength(1);

    expect(jobModel.findByPk).toHaveBeenCalledWith("job-1");
    expect(jobModel.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { type: "daily", status: "pending" },
        limit: 10,
        offset: 5,
      })
    );
  });

  it("updateJobStatus updates status and logs audit with job id", async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    jobModel.findByPk.mockResolvedValue({ id: "job-1", status: "pending", update });
    auditModel.create.mockResolvedValue({});

    const result = await service.updateJobStatus("job-1", "running");

    expect(update).toHaveBeenCalledWith({ status: "running" });
    expect(auditModel.create).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "job_status_changed",
        jobId: "job-1",
        details: expect.objectContaining({ oldStatus: "pending", newStatus: "running" }),
      })
    );
    expect(result).toEqual(expect.objectContaining({ id: "job-1" }));
  });

  it("completeJob marks job completed/partial and forwards job id to report/audit", async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const job = { id: "job-2", update };
    jobModel.findByPk.mockResolvedValue(job);
    recordModel.findAll.mockResolvedValue([
      { status: "matched", internalRecordId: "pay:1", internalAmount: "10", currency: "USD", discrepancyType: null, resolution: null },
      { status: "discrepancy", internalRecordId: "pay:2", internalAmount: "5", currency: "USD", discrepancyType: "amount_mismatch", discrepancyAmount: "2", resolution: null },
    ]);
    reportModel.create.mockResolvedValue({ id: "report-1" });
    auditModel.create.mockResolvedValue({});

    const result = await service.completeJob("job-2", 2, 1, 1);

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ totalRecords: 2, matchedRecords: 1, discrepancies: 1, status: "partial", completedAt: expect.any(Date) })
    );
    expect(recordModel.findAll).toHaveBeenCalledWith({ where: { jobId: "job-2" } });
    expect(reportModel.create).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job-2" }));
    expect(auditModel.create).toHaveBeenCalledWith(expect.objectContaining({ action: "job_completed", jobId: "job-2" }));
    expect(result).toBe(job);
  });

  it("cancelJob marks job failed with timestamp and logs audit", async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const job = { id: "job-3", update };
    jobModel.findByPk.mockResolvedValue(job);
    auditModel.create.mockResolvedValue({});

    const result = await service.cancelJob("job-3");

    expect(update).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", completedAt: expect.any(Date) }));
    expect(auditModel.create).toHaveBeenCalledWith(expect.objectContaining({ action: "job_cancelled", jobId: "job-3" }));
    expect(result).toBe(job);
  });

  it("getUnresolvedDiscrepancies queries unresolved discrepancy records", async () => {
    recordModel.findAll.mockResolvedValue([{ id: "r1" }]);

    const result = await service.getUnresolvedDiscrepancies();

    expect(recordModel.findAll).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "discrepancy" }),
      })
    );
    expect(result).toEqual([{ id: "r1" }]);
  });
});
