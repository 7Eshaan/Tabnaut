import { resultsDir, writeReport } from './write-report';

/** After an eval run: writes the report (and publishes it with TABNAUT_EVAL_PUBLISH=1). */
export default function globalTeardown() {
  const run = process.env.TABNAUT_EVAL_RUN;
  if (!run) return;
  const report = writeReport([resultsDir(run)], process.env.TABNAUT_EVAL_PUBLISH === '1');
  if (report) console.log(`\nEval report: ${report}`);
}
