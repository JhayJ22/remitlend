import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../errors/AppError.js';
import { ErrorCode } from '../errors/errorCodes.js';
import {
  DATA_QUALITY_CONTRACTS,
  dataQualityContractService,
  dataQualityRegistryDigest,
} from '../services/dataQualityContractService.js';

export const listDataQualityContracts = async (_req: Request, res: Response): Promise<void> => {
  const latestRuns = await dataQualityContractService.getLatestRunResults();
  const latestByName = new Map<string, Record<string, unknown>>();
  for (const row of latestRuns) {
    latestByName.set(String(row.contract_name), row);
  }

  const contracts = DATA_QUALITY_CONTRACTS.map((c) => {
    const latest = latestByName.get(c.name);
    return {
      name: c.name,
      table: c.table,
      checkType: c.checkType,
      severity: c.severity,
      description: c.description,
      blocksReportTypes: c.blocksReportTypes,
      latestRun: latest
        ? {
            runId: latest.run_id,
            passed: latest.passed,
            violationCount: Number(latest.violation_count),
            detail: latest.detail,
            checkedAt: latest.checked_at,
          }
        : null,
    };
  });

  const anyFailingCritical = contracts.some(
    (c) => c.severity === 'critical' && c.latestRun && !c.latestRun.passed,
  );

  res.status(anyFailingCritical ? 503 : 200).json({
    success: !anyFailingCritical,
    data: {
      registryDigest: dataQualityRegistryDigest(),
      contractCount: contracts.length,
      anyFailingCritical,
      contracts,
    },
  });
};

export const runDataQualityContracts = async (req: Request, res: Response): Promise<void> => {
  const bodySchema = z.object({
    contractNames: z.array(z.string().min(1)).optional(),
  });
  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw AppError.badRequest('Invalid request body', ErrorCode.VALIDATION_ERROR, 'contractNames');
  }

  const report = await dataQualityContractService.run(parsed.data.contractNames);
  res.status(report.passed ? 200 : 503).json({ success: report.passed, data: report });
};

export const getDataQualityContract = async (req: Request, res: Response): Promise<void> => {
  const name = String(req.params.name);
  const def = DATA_QUALITY_CONTRACTS.find((c) => c.name === name);
  if (!def) {
    throw AppError.notFound(
      `Data quality contract '${name}' not found`,
      ErrorCode.NOT_FOUND,
      'name',
    );
  }

  const rawLimit = req.query.limit;
  const limit =
    typeof rawLimit === 'string' && /^\d+$/.test(rawLimit)
      ? Math.min(Number(rawLimit), 200)
      : 50;

  const history = await dataQualityContractService.getContractHistory(name, limit);
  res.json({
    success: true,
    data: {
      contract: {
        name: def.name,
        table: def.table,
        checkType: def.checkType,
        severity: def.severity,
        description: def.description,
        blocksReportTypes: def.blocksReportTypes,
      },
      history,
    },
  });
};
