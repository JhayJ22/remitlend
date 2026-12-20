import type { Request, Response } from 'express';
import { evaluateRuntimeControls } from '../services/runtimeControlsService.js';

export function getRuntimeControlsChecklist(_req: Request, res: Response): void {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: evaluateRuntimeControls() });
}
