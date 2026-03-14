#!/usr/bin/env node
/*
  nightly-security-audit.mjs (lite)

  Purpose: explicit nightly security/audit summary with low risk and no sudo.
  - Collects a fixed set of checks.
  - Writes a JSON receipt into BeforeKMD and a text report into /tmp.
  - Does not modify system settings.

  Output:
    /tmp/openclaw/security-reports/report-YYYY-MM-DD.txt
    <BeforeKMD>/00.Inbox/DailyRecords/_autolog_security/YYYY-MM-DD.json

  Note: This is a "collector". The cron job should announce a short summary line.
*/

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', ...opts });
}

function safe(fn, fallback) {
  try { return fn(); } catch (e) { return fallback(String(e)); }
}

function todayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${da}`;
}

const workspace = process.env.OPENCLAW_WORKSPACE || process.cwd();
const toolsPath = path.join(workspace, 'TOOLS.md');

let vaultRoot = '/Users/beforesun/Library/CloudStorage/OneDrive-个人/BeforeKMD';
try {
  const tools = fs.readFileSync(toolsPath, 'utf8');
  const m = tools.match(/- Vault: `([^`]+)`/);
  if (m?.[1]) vaultRoot = m[1];
} catch {}

const date = todayLocal();
const tmpDir = '/tmp/openclaw/security-reports';
fs.mkdirSync(tmpDir, { recursive: true });

const reportPath = path.join(tmpDir, `report-${date}.txt`);

const items = [];
const add = (name, ok, detail, extra = {}) => items.push({ name, ok: !!ok, detail, ...extra });

// 1) OpenClaw status (basic)
const statusOut = safe(
  () => sh('openclaw', ['status']),
  (err) => `ERROR: ${err}`
);
add('platform_status', !statusOut.startsWith('ERROR:'), 'openclaw status collected');

// 2) Cron scheduler status + job inventory
const cronStatus = safe(
  () => JSON.parse(sh('openclaw', ['cron', 'status'])),
  () => null
);
add('cron_scheduler', cronStatus?.enabled === true, cronStatus ? `enabled=${cronStatus.enabled} jobs=${cronStatus.jobs}` : 'cron status unavailable');

const cronList = safe(
  () => JSON.parse(sh('openclaw', ['cron', 'list', '--json', '--timeout', '60000'])),
  () => ({ jobs: [], error: true })
);
add('cron_inventory', Array.isArray(cronList.jobs), `jobs=${Array.isArray(cronList.jobs) ? cronList.jobs.length : 0}`);

// 3) Skills readiness
const skillsCheck = safe(
  () => sh('openclaw', ['skills', 'check']),
  (err) => `ERROR: ${err}`
);
add('skills_check', !skillsCheck.startsWith('ERROR:'), 'openclaw skills check collected');

// 4) Workspace git status
const gitStatus = safe(
  () => sh('git', ['-C', workspace, 'status', '--porcelain']),
  (err) => `ERROR: ${err}`
);
add('workspace_git_clean', gitStatus === '', gitStatus === '' ? 'clean' : `dirty (${gitStatus.split(/\r?\n/).filter(Boolean).length} changes)`);

// 5) Config file permissions (best-effort)
const ocDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), '.openclaw');
const openclawJson = path.join(ocDir, 'openclaw.json');
const pairedJson = path.join(ocDir, 'devices', 'paired.json');

function permStr(p) {
  try {
    const st = fs.statSync(p);
    const mode = st.mode & 0o777;
    return { exists: true, mode, oct: mode.toString(8).padStart(3, '0') };
  } catch {
    return { exists: false, mode: null, oct: null };
  }
}

const p1 = permStr(openclawJson);
add('perm_openclaw_json', p1.exists && p1.mode <= 0o600, p1.exists ? `mode=${p1.oct}` : 'missing', { path: openclawJson });

const p2 = permStr(pairedJson);
add('perm_paired_json', p2.exists && p2.mode <= 0o600, p2.exists ? `mode=${p2.oct}` : 'missing', { path: pairedJson });

// Overall
const ok = items.every(i => i.ok);

const summaryLines = [];
summaryLines.push(`🛡️ OpenClaw 每日安全巡检简报 (${date})`);
summaryLines.push('');
let idx = 1;
for (const it of items) {
  const mark = it.ok ? '✅' : '⚠️';
  summaryLines.push(`${idx}. ${it.name}: ${mark} ${it.detail}`);
  idx += 1;
}
summaryLines.push('');
summaryLines.push(`📝 详细报告: ${reportPath}`);

fs.writeFileSync(reportPath, summaryLines.join('\n') + '\n');

// Vault receipt JSON
const receiptDir = path.join(vaultRoot, '00.Inbox', 'DailyRecords', '_autolog_security');
fs.mkdirSync(receiptDir, { recursive: true });
const receiptPath = path.join(receiptDir, `${date}.json`);
const receipt = {
  version: 1,
  date,
  ok,
  vaultRoot,
  workspace,
  reportPath,
  items,
};
fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));

console.log(`ok: nightly security audit collected (ok=${ok}) receipt=${receiptPath}`);
process.exit(ok ? 0 : 1);
