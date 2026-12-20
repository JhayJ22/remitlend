import { evaluateRuntimeControls } from '../services/runtimeControlsService.js';

const report = evaluateRuntimeControls();
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.overall === 'fail' ? 1 : 0;
