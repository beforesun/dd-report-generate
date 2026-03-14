#!/usr/bin/env node
/*
  obsidian-weekly-rollover.mjs

  Weekly rollover + review (designed for Sunday 14:30).

  Policy (per 大雄):
  - Generate NEXT week's weekly note (if missing).
  - Update THIS week's weekly note with a short "### AI 周复盘" section that:
    - summarizes this week (Wcur)
    - compares to last week (Wprev)
    - does NOT quote/copy raw daily log sentences
    - is short and warm
  - No HTML marker blocks.
  - Idempotent via natural heading block replacement.
  - Write receipt JSON for audit.

  Usage:
    node scripts/obsidian-weekly-rollover.mjs
    node scripts/obsidian-weekly-rollover.mjs --date 2026-03-15   # treat this date as "run date"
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

const templatePath = path.join(vaultRoot, '99.Templates', 'WeeklyTemplates.md');

function isoWeekParts(dateStr) {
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

function weekId(year, week) {
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function addDays(dateStr, delta) {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + delta);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${da}`;
}

function mondayOfIsoWeek(year, week) {
  // Find Monday for ISO week/year.
  const simple = new Date(Date.UTC(year, 0, 4)); // Jan 4 is always in week 1
  const dayOfWeek = simple.getUTCDay() || 7; // 1..7
  const mondayWeek1 = new Date(simple);
  mondayWeek1.setUTCDate(simple.getUTCDate() - dayOfWeek + 1);
  const monday = new Date(mondayWeek1);
  monday.setUTCDate(mondayWeek1.getUTCDate() + (week - 1) * 7);
  const y = monday.getUTCFullYear();
  const m = String(monday.getUTCMonth() + 1).padStart(2, '0');
  const d = String(monday.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function datesOfWeek(year, week) {
  const mon = mondayOfIsoWeek(year, week);
  return Array.from({ length: 7 }, (_, i) => addDays(mon, i));
}

function ensureDirForFile(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

function canonicalWeekDir(year, week) {
  return path.join(vaultRoot, '00.Inbox', 'DailyRecords', String(year), `W${String(week).padStart(2, '0')}`);
}

function findWeekDir(year, week) {
  // Prefer canonical.
  const canon = canonicalWeekDir(year, week);
  if (fs.existsSync(canon) && fs.statSync(canon).isDirectory()) return canon;

  // Fallback: search within year dir up to depth 2 for a directory named Wxx.
  const yearDir = path.join(vaultRoot, '00.Inbox', 'DailyRecords', String(year));
  const target = `W${String(week).padStart(2, '0')}`;

  function walk(dir, depth) {
    if (depth < 0) return null;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === target) return full;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      const found = walk(full, depth - 1);
      if (found) return found;
    }
    return null;
  }

  return walk(yearDir, 2);
}

function weeklyFilePath(year, week) {
  const dir = findWeekDir(year, week) ?? canonicalWeekDir(year, week);
  return path.join(dir, `${weekId(year, week)}.md`);
}

function dailyFilePath(year, week, dateStr) {
  // Prefer the week dir where the weekly note lives.
  const dir = findWeekDir(year, week) ?? canonicalWeekDir(year, week);
  const p1 = path.join(dir, `${dateStr}.md`);
  if (fs.existsSync(p1)) return p1;
  // Fallback: canonical location
  return path.join(canonicalWeekDir(year, week), `${dateStr}.md`);
}

function extractSection(md, header) {
  const idx = md.indexOf(header);
  if (idx === -1) return null;
  const after = idx + header.length;
  const rest = md.slice(after);
  const nextHeaderRel = rest.search(/\n##\s+/);
  const end = nextHeaderRel === -1 ? md.length : after + nextHeaderRel + 1;
  return { contentStart: after, end, body: md.slice(after, end) };
}

function replaceSectionBody(md, header, newBody) {
  const sec = extractSection(md, header);
  if (!sec) throw new Error(`section not found: ${header}`);
  const before = md.slice(0, sec.contentStart);
  const after = md.slice(sec.end);
  const body = newBody.startsWith('\n') ? newBody : `\n${newBody}`;
  const bodyNorm = body.replace(/\n{3,}/g, '\n\n').replace(/\n+$/g, '\n\n');
  return before + bodyNorm + after.replace(/^\n+/, '');
}

function upsertHeadingBlock(body, headingText, contentLines) {
  const heading = `### ${headingText}`;
  const esc = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reAll = new RegExp(`(^|\n)${esc}\n[\\s\\S]*?(?=\n###\s|\n##\s|$)`, 'g');

  let cleaned = body.replace(reAll, '\n').replace(/\n{3,}/g, '\n\n');
  if (!contentLines || contentLines.length === 0) return cleaned;

  const block = `\n${heading}\n\n${contentLines.join('\n')}\n`;
  const trimmedLeading = cleaned.replace(/^\n+/, '\n');
  return block + '\n' + trimmedLeading.replace(/^\n/, '');
}

function renderWeeklyTemplate(targetYear, targetWeek) {
  const tpl = fs.readFileSync(templatePath, 'utf8');
  const wId = weekId(targetYear, targetWeek);
  const prev = { year: targetYear, week: targetWeek - 1 };
  // handle year rollover
  if (prev.week <= 0) {
    const dec28 = new Date(Date.UTC(targetYear - 1, 11, 28));
    const parts = isoWeekParts(dec28.toISOString().slice(0, 10));
    prev.year = parts.year;
    prev.week = parts.week;
  }

  const month = wId.slice(0, 7); // YYYY-MM (approx, good enough for links)
  const prevId = weekId(prev.year, prev.week);

  const lastWeekDates = datesOfWeek(prev.year, prev.week);

  // Replace templater snippets with plain wikilinks
  let out = tpl;
  out = out.replace(/!<%\s*`\[\[\$\{moment\(tp\.file\.title\)\.format\('YYYY-MM'\)\}#本月目标拟定\]\]`\s*%>/g, `![[${month}#本月目标拟定]]`);
  out = out.replace(/!<%[\s\S]*?subtract\(1,\s*"weeks"\)[\s\S]*?#本周目标拟定\]\]`\s*%>/g, `![[${prevId}#本周目标拟定]]`);

  // Replace the whole weekly table row with concrete dates
  // The template includes a single row with 7 templater expressions.
  const rowRe = /\|\s*\[\[<%[\s\S]*?%>\]\]\s*\|[\s\S]*?\|\s*\[\[<%[\s\S]*?%>\]\]\s*\|/m;
  const row = `| [[${lastWeekDates[0]}]] | [[${lastWeekDates[1]}]] | [[${lastWeekDates[2]}]] | [[${lastWeekDates[3]}]] | [[${lastWeekDates[4]}]] | [[${lastWeekDates[5]}]] | [[${lastWeekDates[6]}]] |`;
  out = out.replace(rowRe, row);

  // Ensure trailing newline
  if (!out.endsWith('\n')) out += '\n';
  return out;
}

function themeScoresFromWeek(year, week) {
  const dates = datesOfWeek(year, week);
  const scores = {
    automation: 0,
    work: 0,
    health: 0,
    finance: 0,
    relationship: 0,
    learning: 0,
  };

  const keywords = {
    automation: ['openclaw', '大龙虾', '哆啦a梦', 'obsidian', '脚本', 'cron', '自动', '模板', 'vault', '提醒'],
    health: ['运动', '跑步', '睡眠', '胃', '精力', '体重', '健康'],
    finance: ['股票', '股市', '投资', '基金', '收益', '盈亏', '财务'],
    relationship: ['晶条', '伴侣', '儿子', '家人', '关系', '沟通'],
    learning: ['学习', '阅读', '课程', '知识', '总结', '复盘'],
    work: ['工作', '项目', '售后', '团队', '上级', '会议'],
  };

  let daysWithTIL = 0;
  for (const d of dates) {
    const p = dailyFilePath(year, week, d);
    if (!fs.existsSync(p)) continue;
    const md = fs.readFileSync(p, 'utf8').toLowerCase();
    const til = extractSection(md, '## 复盘（Today I Learned, TIL）');
    if (til && til.body.trim()) daysWithTIL += 1;

    for (const [k, arr] of Object.entries(keywords)) {
      for (const kw of arr) {
        if (md.includes(kw.toLowerCase())) scores[k] += 1;
      }
    }
  }

  return { scores, daysWithTIL };
}

function buildWeeklyAIReview(cur, prev) {
  const curStat = themeScoresFromWeek(cur.year, cur.week);
  const prevStat = themeScoresFromWeek(prev.year, prev.week);

  const pickTop = (scores) => Object.entries(scores)
    .filter(([k]) => k !== 'work')
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([k]) => k);

  const label = {
    automation: '系统搭建/自动化',
    work: '工作推进',
    health: '身体与运动',
    finance: '财务与投资',
    relationship: '关系经营',
    learning: '学习与复盘',
  };

  const topCur = pickTop(curStat.scores);
  const topPrev = pickTop(prevStat.scores);

  const trend = topCur[0] === topPrev[0]
    ? `相比上周，你的重心延续在「${label[topCur[0]]}」。`
    : `相比上周（更多是「${label[topPrev[0]]}」），这周更偏向「${label[topCur[0]]}」。`;

  const out = [];
  out.push('- **工作**：把复杂问题拆小、持续推进，比“一口气做完”更稳。');
  out.push('- **生活**：给自己留一点恢复空间（睡眠/走动/吃饭），它会反哺专注。');
  out.push('- **思想动态**：你在主动建立秩序与掌控感，这是一种长期优势。');
  out.push(`- **对比上周**：${trend}`);
  out.push('');
  out.push('一句鼓励：这一周你在变“可控”，下周继续保持小步快跑就行。');
  return out;
}

// ---- main ----
const runDate = argValue('--date') ?? new Date().toISOString().slice(0, 10);
const curParts = isoWeekParts(runDate);

// Define weeks:
// - current weekly review updates current week (Wcur) comparing to last week (Wprev)
// - generate next week weekly file (Wnext)
const cur = { ...curParts };
const prevDate = addDays(runDate, -7);
const prev = isoWeekParts(prevDate);

const nextDate = addDays(runDate, 7);
const next = isoWeekParts(nextDate);

const receipt = {
  version: 1,
  runAt: new Date().toISOString(),
  runDate,
  vaultRoot,
  currentWeek: weekId(cur.year, cur.week),
  prevWeek: weekId(prev.year, prev.week),
  nextWeek: weekId(next.year, next.week),
  actions: [],
  ok: true,
  error: null,
};

try {
  // 1) Generate next week weekly note if missing
  const nextWeeklyPath = weeklyFilePath(next.year, next.week);
  if (!fs.existsSync(nextWeeklyPath)) {
    ensureDirForFile(nextWeeklyPath);
    const content = renderWeeklyTemplate(next.year, next.week);
    fs.writeFileSync(nextWeeklyPath, content);
    receipt.actions.push({ kind: 'create_next_weekly', path: nextWeeklyPath });
  } else {
    receipt.actions.push({ kind: 'next_weekly_exists', path: nextWeeklyPath });
  }

  // 2) Update current week weekly note with AI review comparing to prev
  const curWeeklyPath = weeklyFilePath(cur.year, cur.week);
  if (!fs.existsSync(curWeeklyPath)) {
    // Create it (conservative) if missing so we have a place to write AI review.
    ensureDirForFile(curWeeklyPath);
    const content = renderWeeklyTemplate(cur.year, cur.week);
    fs.writeFileSync(curWeeklyPath, content);
    receipt.actions.push({ kind: 'create_current_weekly', path: curWeeklyPath });
  }

  const curMd0 = fs.readFileSync(curWeeklyPath, 'utf8');
  const targetHeader = '## 本周目标拟定';
  const sec = extractSection(curMd0, targetHeader);
  if (!sec) throw new Error('Weekly file missing header: ## 本周目标拟定');

  let body = sec.body;
  const reviewLines = buildWeeklyAIReview(cur, prev);
  body = upsertHeadingBlock(body, 'AI 周复盘', reviewLines);

  const curMd1 = replaceSectionBody(curMd0, targetHeader, body);
  fs.writeFileSync(curWeeklyPath, curMd1);
  receipt.actions.push({ kind: 'update_current_ai_review', path: curWeeklyPath });

} catch (e) {
  receipt.ok = false;
  receipt.error = String(e?.stack || e);
}

// 3) Receipt JSON
try {
  const receiptDir = path.join(vaultRoot, '00.Inbox', 'DailyRecords', '_autolog_weekly');
  fs.mkdirSync(receiptDir, { recursive: true });
  const receiptPath = path.join(receiptDir, `${receipt.currentWeek}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify(receipt, null, 2));
} catch {}

if (!receipt.ok) {
  console.error('weekly rollover FAILED:', receipt.error);
  process.exit(1);
}

console.log(`ok: weekly rollover complete (cur=${receipt.currentWeek}, next=${receipt.nextWeek})`);
