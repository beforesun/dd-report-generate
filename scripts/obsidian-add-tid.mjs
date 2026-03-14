#!/usr/bin/env node
/*
  obsidian-add-tid.mjs

  Append a timestamped entry under the "## 日志 (Today I Done, TID)" section
  of today's Obsidian daily log in BeforeKMD.

  Usage:
    node scripts/obsidian-add-tid.mjs --date 2026-03-14 --time 09:18 --text "- 完成工作\n- 我给的内容"

  Defaults:
    --date = today (Asia/Shanghai system time)
    --time = current HH:MM
    Vault root is read from TOOLS.md if present, else default hardcoded.
*/

import fs from 'node:fs';
import path from 'node:path';

function argValue(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  return process.argv[idx + 1] ?? null;
}

const date = argValue('--date') ?? new Date().toISOString().slice(0, 10);
const time = argValue('--time') ?? new Date().toTimeString().slice(0, 5);
const text = argValue('--text');

if (!text) {
  console.error('Missing --text');
  process.exit(2);
}

const workspace = process.env.OPENCLAW_WORKSPACE || process.cwd();
const toolsPath = path.join(workspace, 'TOOLS.md');

let vaultRoot = '/Users/beforesun/Library/CloudStorage/OneDrive-个人/BeforeKMD';
try {
  const tools = fs.readFileSync(toolsPath, 'utf8');
  const m = tools.match(/- Vault: `([^`]+)`/);
  if (m?.[1]) vaultRoot = m[1];
} catch {}

function isoWeek(dateStr) {
  // Returns {year, week} per ISO-8601.
  const d = new Date(dateStr + 'T00:00:00');
  // Thursday in current week decides the year.
  const day = (d.getDay() + 6) % 7; // Mon=0..Sun=6
  d.setDate(d.getDate() - day + 3);
  const weekYear = d.getFullYear();
  const firstThursday = new Date(weekYear, 0, 4);
  const firstDay = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDay + 3);
  const week = 1 + Math.round((d - firstThursday) / (7 * 24 * 3600 * 1000));
  return { year: weekYear, week };
}

const { year, week } = isoWeek(date);
const weekStr = String(week).padStart(2, '0');
const dailyPath = path.join(vaultRoot, '00.Inbox', 'DailyRecords', String(year), `W${weekStr}`, `${date}.md`);

if (!fs.existsSync(dailyPath)) {
  console.error(`Daily file not found: ${dailyPath}`);
  process.exit(3);
}

const content = fs.readFileSync(dailyPath, 'utf8');
const tidHeader = '## 日志 (Today I Done, TID)';
const tidIdx = content.indexOf(tidHeader);
if (tidIdx === -1) {
  console.error('TID section header not found');
  process.exit(4);
}

// Insert before next "## " header after TID.
const afterTid = tidIdx + tidHeader.length;
const rest = content.slice(afterTid);
const nextHeaderRel = rest.search(/\n##\s+/);
const insertPos = nextHeaderRel === -1 ? content.length : afterTid + nextHeaderRel + 1; // +1 to keep leading newline

// Support either real newlines or literal "\\n" sequences (useful when passing via CLI args)
const textExpanded = text.replace(/\\n/g, '\n');
const entryLines = textExpanded.trimEnd().split(/\r?\n/).map(l => l.trimEnd());
const normalized = entryLines.map(l => (l.startsWith('-') ? l : `- ${l}`)).join('\n');

// Ensure we don't accumulate excessive blank lines in TID.
const beforeRaw = content.slice(0, insertPos);
// At end of TID content, keep at most ONE blank line.
const before = beforeRaw.replace(/\n{2,}$/g, '\n');

// Exactly one blank line between consecutive entries.
const entry = `\n#### ${time}\n${normalized}\n`;

const after = content.slice(insertPos).replace(/^\n+/, '');
const updated = before + entry + '\n' + after;
fs.writeFileSync(dailyPath, updated);

console.log(`ok: appended TID entry to ${dailyPath}`);
