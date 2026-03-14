#!/usr/bin/env node
/*
  collect-cron-health.mjs

  0-token-ish health collection script.
  - Collects cron scheduler status + job metadata.
  - Best-effort attempts to fetch run history per job.

  Output:
    - writes JSON to health/cron-health.json
    - prints a one-line summary to stdout
*/

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function shJson(cmd, args) {
  const out = execFileSync(cmd, args, { encoding: 'utf8' });
  return JSON.parse(out);
}

function safeJson(fn, fallback) {
  try { return fn(); } catch (e) { return fallback; }
}

const workspace = process.env.OPENCLAW_WORKSPACE || process.cwd();
const outDir = path.join(workspace, 'health');
fs.mkdirSync(outDir, { recursive: true });

const now = new Date();

const cronStatus = safeJson(
  () => shJson('openclaw', ['cron', 'status']),
  { error: 'cron status failed' }
);

const cronList = safeJson(
  () => shJson('openclaw', ['cron', 'list', '--json', '--timeout', '60000']),
  { jobs: [], error: 'cron list failed' }
);

const jobs = Array.isArray(cronList.jobs) ? cronList.jobs : [];

const perJob = [];
let anyNeedsIteration = false;
const issues = [];

if (cronStatus?.enabled !== true) {
  anyNeedsIteration = true;
  issues.push({ kind: 'cron_disabled', message: 'Cron scheduler not enabled' });
}

if (!Number.isFinite(cronStatus?.nextWakeAtMs)) {
  // Not always fatal, but suspicious when jobs exist.
  if (jobs.length > 0) {
    anyNeedsIteration = true;
    issues.push({ kind: 'no_next_wake', message: 'Cron has jobs but nextWakeAtMs is missing' });
  }
}

for (const j of jobs) {
  const id = j?.id;
  const enabled = !!j?.enabled;
  const nextRunAtMs = j?.state?.nextRunAtMs ?? null;

  let runs = null;
  let runsSupported = true;

  if (id) {
    const runsResp = safeJson(
      () => shJson('openclaw', ['cron', 'runs', '--id', id, '--limit', '10', '--timeout', '60000']),
      null
    );

    if (runsResp && Array.isArray(runsResp.entries)) {
      runs = runsResp.entries;
    } else {
      runsSupported = false;
    }
  } else {
    runsSupported = false;
  }

  // Best-effort failure detection.
  // We don't assume a fixed schema; we just look for common fields.
  let consecutiveFailures = null;
  let successRateLast10 = null;

  if (Array.isArray(runs)) {
    const last = runs.slice(0, 10);

    const isOk = (e) => {
      if (typeof e?.ok === 'boolean') return e.ok;
      if (typeof e?.success === 'boolean') return e.success;
      if (typeof e?.status === 'string') return e.status.toLowerCase() === 'ok' || e.status.toLowerCase() === 'success';
      if (typeof e?.exitCode === 'number') return e.exitCode === 0;
      return null;
    };

    const oks = last.map(isOk).filter(v => v !== null);
    if (oks.length > 0) {
      successRateLast10 = oks.filter(Boolean).length / oks.length;

      let streak = 0;
      for (const v of oks) {
        if (v === false) streak += 1;
        else break;
      }
      consecutiveFailures = streak;

      if (consecutiveFailures >= 2) {
        anyNeedsIteration = true;
        issues.push({ kind: 'consecutive_failures', jobId: id, jobName: j?.name, consecutiveFailures });
      }
      if (successRateLast10 !== null && successRateLast10 < 0.9) {
        anyNeedsIteration = true;
        issues.push({ kind: 'low_success_rate', jobId: id, jobName: j?.name, successRateLast10 });
      }
    }
  }

  // Basic sanity checks.
  if (enabled && nextRunAtMs === null) {
    anyNeedsIteration = true;
    issues.push({ kind: 'enabled_job_missing_next_run', jobId: id, jobName: j?.name });
  }

  perJob.push({
    id,
    name: j?.name ?? null,
    enabled,
    schedule: j?.schedule ?? null,
    sessionTarget: j?.sessionTarget ?? null,
    nextRunAtMs,
    runsSupported,
    consecutiveFailures,
    successRateLast10,
  });
}

const report = {
  version: 1,
  generatedAt: now.toISOString(),
  cronStatus,
  jobCount: jobs.length,
  jobs: perJob,
  issues,
  needs_iteration: anyNeedsIteration,
};

const outPath = path.join(outDir, 'cron-health.json');
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));

const summary = `cron-health v1: jobs=${jobs.length} needs_iteration=${anyNeedsIteration} issues=${issues.length} → ${path.relative(workspace, outPath)}`;
console.log(summary);
