#!/usr/bin/env node
/*
  obsidian-daily-automation.mjs

  At a fixed time daily (e.g., 00:05 Asia/Shanghai):
  1) Create today's daily note from template if missing.
  2) Extract 3–5 TODOs from yesterday's TID and write them as checkboxes into today's TIP.
  3) Summarize yesterday's TID into yesterday's TIL (lightweight deterministic summary v1).
  4) Write a machine-readable receipt JSON (audit trail).

  Conservative behavior:
  - Only touches the two daily files (today + yesterday) and the receipt file.
  - Uses idempotent marker blocks to avoid duplicate inserts.

  Usage:
    node scripts/obsidian-daily-automation.mjs
    node scripts/obsidian-daily-automation.mjs --date 2026-03-14   # treat as "today" for testing
*/

import fs from 'node:fs';
import path from 'node:path';

function argValue(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  return process.argv[idx + 1] ?? null;
}

const workspace = process.env.OPENCLAW_WORKSPACE || process.cwd();
const toolsPath = path.join(workspace, 'TOOLS.md');

let vaultRoot = '/Users/beforesun/Library/CloudStorage/OneDrive-个人/BeforeKMD';
try {
  const tools = fs.readFileSync(toolsPath, 'utf8');
  const m = tools.match(/- Vault: `([^`]+)`/);
  if (m?.[1]) vaultRoot = m[1];
} catch {}

const templatePath = path.join(vaultRoot, '99.Templates', 'DailyLogTemplates.md');

function isoWeek(dateStr) {
  // Returns {year, week} per ISO-8601.
  const d = new Date(dateStr + 'T00:00:00');
  const day = (d.getDay() + 6) % 7; // Mon=0..Sun=6
  d.setDate(d.getDate() - day + 3);
  const weekYear = d.getFullYear();
  const firstThursday = new Date(weekYear, 0, 4);
  const firstDay = (firstThursday.getDay() + 6) % 7;
  firstThursday.setDate(firstThursday.getDate() - firstDay + 3);
  const week = 1 + Math.round((d - firstThursday) / (7 * 24 * 3600 * 1000));
  return { year: weekYear, week };
}

function addDays(dateStr, delta) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + delta);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${da}`;
}

function dailyPathFor(dateStr) {
  const { year, week } = isoWeek(dateStr);
  const weekStr = String(week).padStart(2, '0');
  return path.join(vaultRoot, '00.Inbox', 'DailyRecords', String(year), `W${weekStr}`, `${dateStr}.md`);
}

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function renderTemplate(dateStr) {
  const { year, week } = isoWeek(dateStr);
  const weekStr = String(week).padStart(2, '0');
  let tpl = fs.readFileSync(templatePath, 'utf8');

  // Replace template title
  tpl = tpl.replace(/^#\s*\{\{date:YYYY-MM-DD\}\}\s*$/m, `# ${dateStr}`);

  // Replace Obsidian Templater snippet with plain wikilink
  const weeklyLink = `![[${year}-W${weekStr}#本周目标拟定]]`;
  tpl = tpl.replace(/!<%[\s\S]*?%>/m, weeklyLink);

  // If template already has the link line plain, keep it.
  if (!tpl.includes(weeklyLink)) {
    // best-effort insert after frontmatter separator if needed
  }

  // Normalize line endings and ensure trailing newline
  if (!tpl.endsWith('\n')) tpl += '\n';
  return tpl;
}

function extractSection(md, header) {
  const idx = md.indexOf(header);
  if (idx === -1) return null;
  const after = idx + header.length;
  const rest = md.slice(after);
  const nextHeaderRel = rest.search(/\n##\s+/);
  const end = nextHeaderRel === -1 ? md.length : after + nextHeaderRel + 1;
  return {
    start: idx,
    contentStart: after,
    end,
    body: md.slice(after, end),
  };
}

function replaceSectionBody(md, header, newBody) {
  const sec = extractSection(md, header);
  if (!sec) throw new Error(`section not found: ${header}`);
  const before = md.slice(0, sec.contentStart);
  const after = md.slice(sec.end);
  // Ensure body begins with a newline
  const body = newBody.startsWith('\n') ? newBody : `\n${newBody}`;
  // Ensure exactly one blank line before next header
  const bodyNorm = body.replace(/\n{3,}/g, '\n\n').replace(/\n+$/g, '\n\n');
  return before + bodyNorm + after.replace(/^\n+/, '');
}

function normalizeBullets(lines) {
  return lines
    .map(l => l.replace(/^\s+/, '').trimEnd())
    .filter(l => l.length > 0)
    .map(l => l.startsWith('-') ? l.replace(/^[-*]\s*/, '') : l)
    .map(l => l.trim())
    .filter(l => l.length > 0);
}

function isGenericNoise(item) {
  const t = item.trim();
  return (
    t === '完成工作' ||
    t === '工作' ||
    /^done\b/i.test(t)
  );
}

function pickTodosFromTid(tidBody, min = 3, max = 5) {
  const lines = tidBody.split(/\r?\n/);

  // Preference A (大雄): only extract *indented sub-bullets* (more concrete actions).
  // Matches lines like "\t- xxx" or "    - xxx".
  const subBulletLines = lines.filter(l => /^\s{2,}[-*]\s+/.test(l) || /^\t+[-*]\s+/.test(l));
  const subBulletsAll = normalizeBullets(subBulletLines);
  const subBullets = subBulletsAll.filter(b => !isGenericNoise(b));

  // Prefer lines that look like unfinished/next actions
  const signal = /(未完成|待办|待\b|下一步|明天|follow\s*up|跟进|需要|TODO|todo)/i;
  const preferred = subBullets.filter(b => signal.test(b));
  const pool = preferred.length ? preferred : subBullets;

  const seen = new Set();
  const picked = [];
  for (let i = pool.length - 1; i >= 0; i--) {
    const item = pool[i].replace(/^\[(x| )\]\s*/i, '').trim();
    if (!item) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    picked.push(item);
    if (picked.length >= max) break;
  }
  picked.reverse();

  // If insufficient sub-bullets, don't invent; keep what we have.
  // (We will still write a placeholder if none were found.)
  return picked.slice(0, max);
}

function upsertHeadingBlock(body, headingText, contentLines) {
  // Natural, human-readable idempotence: manage the block under a "### <headingText>" heading.
  // Implementation: remove ALL existing blocks with that heading, then (optionally) insert one fresh block.
  const heading = `### ${headingText}`;
  const esc = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reAll = new RegExp(`(^|\n)${esc}\n[\\s\\S]*?(?=\n###\s|\n##\s|$)`, 'g');

  // Remove all existing occurrences
  let cleaned = body.replace(reAll, '\n');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n');

  // If no content to write, just return cleaned.
  if (!contentLines || contentLines.length === 0) {
    return cleaned;
  }

  const block = `\n${heading}\n\n${contentLines.join('\n')}\n`;

  // Insert near top of section body (after initial blank lines)
  const trimmedLeading = cleaned.replace(/^\n+/, '\n');
  return block + '\n' + trimmedLeading.replace(/^\n/, '');
}

function summarizeTidPsychStyle(tidBody) {
  // No LLM: generate a warm, psychologist-like reflection with light structure.
  const lines = tidBody.split(/\r?\n/);
  const bulletsAll = normalizeBullets(lines.filter(l => /^\s*[-*]\s+/.test(l)));
  const bullets = bulletsAll.filter(b => !isGenericNoise(b));

  const themes = bullets.slice(0, 6);
  const mention = themes.length ? `今天你主要在忙：${themes.slice(0, 3).join('；')}。` : '今天的记录不多，但能看出你仍在推进事情。';

  const out = [];
  out.push(`${mention}`);
  out.push('');
  out.push('从“工作 / 生活 / 思想动态”三个角度，我帮你把这一天轻轻收一收：');
  out.push('');

  // Work
  out.push('- **工作**：你在推进具体问题的排查与落地，属于“做中学”的节奏。哪怕还没完全搞定，也是在缩小不确定性。');
  // Life
  out.push('- **生活**：如果今天被琐事和系统配置牵着走，记得给自己留一点休息缝隙——恢复力也是生产力。');
  // Mind
  out.push('- **思想动态**：你在“想把系统训好”这件事上投入了耐心与掌控感，这很重要；别用结果否定过程。');
  out.push('');
  out.push('最后一句鼓励：今天不是白忙——你是在把一件复杂事变得可控。明天只要再推进一小步，就会更顺。');

  return out;
}

// --- main ---
const today = argValue('--date') ?? new Date().toISOString().slice(0, 10);
const yesterday = addDays(today, -1);

const receipt = {
  version: 1,
  runAt: new Date().toISOString(),
  vaultRoot,
  templatePath,
  today,
  yesterday,
  actions: [],
  ok: true,
  error: null,
};

try {
  // 1) Ensure today's file exists
  const todayPath = dailyPathFor(today);
  if (!fs.existsSync(todayPath)) {
    ensureDirForFile(todayPath);
    const rendered = renderTemplate(today);
    fs.writeFileSync(todayPath, rendered);
    receipt.actions.push({ kind: 'create_today', path: todayPath });
  } else {
    receipt.actions.push({ kind: 'today_exists', path: todayPath });
  }

  // 2) Extract yesterday TID -> today TIP
  const yPath = dailyPathFor(yesterday);
  if (fs.existsSync(yPath)) {
    const yMd = fs.readFileSync(yPath, 'utf8');
    const tid = extractSection(yMd, '## 日志 (Today I Done, TID)');
    if (!tid) throw new Error('Yesterday TID section missing');

    const todos = pickTodosFromTid(tid.body, 3, 5);
    const checkboxes = todos.map(t => `- [ ] ${t}`);

    const tMd0 = fs.readFileSync(todayPath, 'utf8');
    const tipHeader = '## 今天任务(Today I Plan, TIP)';
    const tip = extractSection(tMd0, tipHeader);
    if (!tip) throw new Error('Today TIP section missing');

    let tipBody = tip.body;

    // Clean legacy HTML marker blocks from older versions.
    tipBody = tipBody
      .replace(/<!--\s*autoclaw:tip_from_yesterday:start\s*-->\s*\n?/g, '')
      .replace(/<!--\s*autoclaw:tip_from_yesterday:end\s*-->\s*\n?/g, '')
      .replace(/<!--\s*autoclaw:[^>]*?-->\s*\n?/g, '');

    // Per 大雄: if no extractable todos, do NOT write anything.
    // No HTML marker blocks; use a natural heading block for idempotence.
    const nextTipBody = upsertHeadingBlock(tipBody, '昨日提取（待办）', checkboxes);

    if (checkboxes.length > 0 && nextTipBody !== tip.body) {
      const tMd1 = replaceSectionBody(tMd0, tipHeader, nextTipBody);
      fs.writeFileSync(todayPath, tMd1);
      receipt.actions.push({ kind: 'write_tip', path: todayPath, count: checkboxes.length });
    } else {
      // If 0 items, leave TIP untouched (and don't create/remove any block).
      receipt.actions.push({ kind: 'skip_tip_empty', path: todayPath });
    }

    // 3) Summarize yesterday TID -> yesterday TIL
    const tilHeader = '## 复盘（Today I Learned, TIL）';
    const til = extractSection(yMd, tilHeader);
    if (!til) throw new Error('Yesterday TIL section missing');

    let tilBody = til.body;

    // Remove any legacy HTML marker blocks from earlier versions
    tilBody = tilBody.replace(/<!--\s*autoclaw:[^>]*?-->\s*\n?/g, '');
    // Remove legacy mechanical summary bullets from v0/v1
    tilBody = tilBody
      .replace(/^\s*-\s*\*\*(完成条目数|关键进展|明日优先)\*\*：.*\n?/gm, '')
      .replace(/\n{3,}/g, '\n\n');

    const tilLines = summarizeTidPsychStyle(tid.body);
    tilBody = upsertHeadingBlock(tilBody, 'AI复盘', tilLines);

    const yMd1 = replaceSectionBody(yMd, tilHeader, tilBody);
    fs.writeFileSync(yPath, yMd1);

    receipt.actions.push({ kind: 'write_til', path: yPath, lines: tilLines.length });
  } else {
    receipt.actions.push({ kind: 'yesterday_missing', path: yPath });
  }

} catch (e) {
  receipt.ok = false;
  receipt.error = String(e?.stack || e);
}

// 4) Receipt
try {
  const receiptDir = path.join(vaultRoot, '00.Inbox', 'DailyRecords', '_autolog');
  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptPath = path.join(receiptDir, `${today}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
} catch (e) {
  // do not throw
}

if (!receipt.ok) {
  console.error('autoclaw daily automation FAILED:', receipt.error);
  process.exit(1);
}

console.log(`ok: daily automation complete for ${today} (receipt in _autolog/${today}.json)`);
