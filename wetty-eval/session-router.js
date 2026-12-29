const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const httpProxy = require('http-proxy');

const host = '127.0.0.1';
const routerPort = 13000;
const sessionBasePort = 3100;
const publicBase = '/wetty';
const maxSessions = 64;
const sessionRegex = /^[a-zA-Z0-9_-]{1,32}$/;
const sessionOrderFile = path.join('/home/hashang/myagent/wetty-eval', 'session-order.json');
const sessionMetaFile = path.join('/home/hashang/myagent/wetty-eval', 'session-meta.json');
const notesDir = '/home/hashang/eds-backup/agent';
const workHistoryExportScript = '/home/hashang/myagent/export_sessions_xls.sh';
const workHistoryFile = '/tmp/my-sessions.xls';

const proxy = httpProxy.createProxyServer({
  ws: true,
  xfwd: true,
});

const sessions = new Map();

function loadSessionMeta() {
  try {
    const data = JSON.parse(fs.readFileSync(sessionMetaFile, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function saveSessionMeta(meta) {
  fs.writeFileSync(sessionMetaFile, JSON.stringify(meta, null, 2) + '\n');
}

function ensureSessionMeta(name) {
  const meta = loadSessionMeta();
  const now = new Date().toISOString();
  const creator = process.env.SUDO_USER || process.env.USER || process.env.LOGNAME || '';
  if (!meta[name]) {
    meta[name] = { createdAt: now, lastUsedAt: now, creator, summary: '' };
    saveSessionMeta(meta);
  }
  return meta;
}

function updateSessionMeta(name, updates) {
  const meta = ensureSessionMeta(name);
  meta[name] = { ...meta[name], ...updates };
  saveSessionMeta(meta);
  return meta[name];
}

function removeSessionMeta(name) {
  const meta = loadSessionMeta();
  if (meta[name]) {
    delete meta[name];
    saveSessionMeta(meta);
  }
}

function loadSessionOrder() {
  try {
    const data = JSON.parse(fs.readFileSync(sessionOrderFile, 'utf8'));
    return Array.isArray(data) ? data.filter((name) => sessionRegex.test(name)) : [];
  } catch {
    return [];
  }
}

function saveSessionOrder(names) {
  fs.writeFileSync(sessionOrderFile, JSON.stringify(names, null, 2) + '\n');
}

function mergeSessionOrder(names) {
  const current = new Set(names);
  const ordered = loadSessionOrder().filter((name) => current.has(name));
  names.forEach((name) => {
    if (!ordered.includes(name)) {
      ordered.push(name);
    }
  });
  saveSessionOrder(ordered);
  return ordered;
}

function removeSessionFromOrder(name) {
  const next = loadSessionOrder().filter((item) => item !== name);
  saveSessionOrder(next);
}

function formatTime(iso) {
  if (!iso) {
    return '-';
  }
  return new Date(iso).toLocaleString('zh-CN', { hour12: false });
}

function getSessionCapture(name, lines = 200) {
  try {
    return execFileSync('tmux', ['capture-pane', '-p', '-t', name, '-S', `-${lines}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd();
  } catch {
    return '';
  }
}

function summarizeCapture(content) {
  const line = content.split('\n').map((item) => item.trim()).find(Boolean) || '';
  return line.slice(0, 160);
}

function extractPrompt(content) {
  const lines = content.split('\n').map((item) => item.trim()).filter(Boolean);
  for (const line of lines) {
    const match = line.match(/([A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^$#\n]*[$#])/);
    if (match) {
      return match[1];
    }
  }
  return '';
}

function moveSession(name, direction) {
  const order = loadSessionOrder();
  const index = order.indexOf(name);
  if (index === -1) {
    return false;
  }
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= order.length) {
    return false;
  }
  [order[index], order[target]] = [order[target], order[index]];
  saveSessionOrder(order);
  return true;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function decodeXml(value) {
  return value
    .replaceAll('&apos;', "'")
    .replaceAll('&#39;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&');
}

function readWorkHistory() {
  let xml = '';
  try {
    xml = fs.readFileSync(workHistoryFile, 'utf8');
  } catch {
    return [];
  }

  const rows = [...xml.matchAll(/<Row>([\s\S]*?)<\/Row>/g)]
    .map((row) => [...row[1].matchAll(/<Data\b[^>]*>([\s\S]*?)<\/Data>/g)].map((cell) => decodeXml(cell[1].trim())));
  // The first row is the fixed spreadsheet header.
  return rows.slice(1).filter((row) => row.length >= 3 && row[0] && row[1]).map((row) => ({
    sessionId: row[0], summary: row[1], workspace: row[2],
  }));
}

function refreshWorkHistory() {
  try {
    execFileSync(workHistoryExportScript, [workHistoryFile], {
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const records = readWorkHistory();
    return { records, message: `已刷新，共 ${records.length} 条工作历史。`, error: false };
  } catch (error) {
    const detail = error.stderr ? String(error.stderr).trim() : error.message;
    return { records: readWorkHistory(), message: `刷新失败：${detail || '无法执行导出脚本'}`, error: true };
  }
}

function renderWorkHistoryPage(records, message = '', error = false) {
  const rows = records.map((item) => `<tr><td><code>${escapeHtml(item.sessionId)}</code></td><td>${escapeHtml(item.summary)}</td><td><code>${escapeHtml(item.workspace)}</code></td></tr>`).join('');
  const status = message
    ? `<p class="status${error ? ' error' : ''}">${escapeHtml(message)}</p>`
    : records.length
      ? `<p class="status">已读取 ${records.length} 条记录：<code>${escapeHtml(workHistoryFile)}</code></p>`
      : `<p class="status empty">尚未找到可显示的工作历史。请点击“刷新”生成并读取 <code>${escapeHtml(workHistoryFile)}</code>。</p>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>工作历史 · Mars Console</title>
  <style>
    body { font-family: sans-serif; margin: 0; color: #1f2937; background: #f5f7fb; }
    main { max-width: 1180px; margin: 40px auto; padding: 0 24px; }
    h1 { margin: 0; font-size: 32px; }
    .top { display: flex; justify-content: space-between; align-items: center; gap: 16px; margin-bottom: 8px; }
    .back { color: #315f96; text-decoration: none; }
    .back:hover { text-decoration: underline; }
    button { min-height: 40px; padding: 8px 18px; font-size: 16px; border: 1px solid #2869ad; border-radius: 7px; background: #3478bc; color: white; cursor: pointer; }
    button:hover { background: #2869ad; }
    .status { margin: 18px 0; padding: 12px 14px; border: 1px solid #cdddef; border-radius: 8px; background: #fff; }
    .status.empty { border-style: dashed; color: #586574; }
    .status.error { color: #a12424; border-color: #edc6c6; background: #fff8f8; }
    .table-wrap { overflow-x: auto; border: 1px solid #d9e2f0; border-radius: 10px; background: #fff; }
    table { width: 100%; border-collapse: collapse; min-width: 760px; }
    th, td { padding: 13px 14px; text-align: left; vertical-align: top; border-bottom: 1px solid #e7edf5; }
    th { background: #edf4fc; white-space: nowrap; }
    tr:last-child td { border-bottom: 0; }
    td:nth-child(1) { width: 27%; } td:nth-child(2) { width: 43%; } td:nth-child(3) { width: 30%; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .92em; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <div class="top"><div><p><a class="back" href="/">← 返回 Mars Console</a></p><h1>🗂 工作历史</h1></div><form method="POST" action="/history/refresh"><button type="submit">刷新</button></form></div>
    ${status}
    <div class="table-wrap"><table><thead><tr><th>session id</th><th>summary</th><th>workspace</th></tr></thead><tbody>${rows || '<tr><td colspan="3">暂无记录</td></tr>'}</tbody></table></div>
  </main>
</body>
</html>`;
}

function getSessionPort(name) {
  let hash = 0;
  for (const char of name) {
    hash = (hash * 131 + char.charCodeAt(0)) % 50000;
  }
  return sessionBasePort + (hash % 1000);
}

function isSessionAlive(session) {
  return session && session.process && session.process.exitCode === null && !session.process.killed;
}

function waitForPort(port, timeoutMs = 15000) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const socket = net.createConnection({ host, port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - startedAt >= timeoutMs) {
          reject(new Error(`Wetty did not start on port ${port}`));
        } else {
          setTimeout(probe, 100);
        }
      });
    };
    probe();
  });
}

function ensureSession(name) {
  const existing = sessions.get(name);
  if (isSessionAlive(existing)) {
    return existing;
  }

  if (!existing && sessions.size >= maxSessions) {
    throw new Error('too many sessions');
  }

  const port = getSessionPort(name);
  const basePath = `${publicBase}/session/${name}`;
  ensureSessionMeta(name);
  const child = spawn(
    'npx',
    [
      'wetty',
      '--host',
      host,
      '--port',
      String(port),
      '--base',
      basePath,
      '--command',
      `/home/hashang/myagent/wetty-eval/run-tmux-session.sh ${name}`,
    ],
    {
      cwd: '/home/hashang/myagent/wetty-eval',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  child.stdout.on('data', (chunk) => {
    process.stdout.write(`[wetty:${name}] ${chunk}`);
  });
  child.stderr.on('data', (chunk) => {
    process.stderr.write(`[wetty:${name}] ${chunk}`);
  });

  const record = { name, port, basePath, process: child };
  record.ready = waitForPort(port);
  child.on('exit', () => {
    const current = sessions.get(name);
    if (current && current.process.pid === child.pid) {
      sessions.delete(name);
    }
  });
  sessions.set(name, record);
  return record;
}

function disconnectSession(name) {
  const session = sessions.get(name);
  if (!session) {
    return false;
  }
  session.process.kill('SIGTERM');
  sessions.delete(name);
  return true;
}

function getAvailableSessions() {
  const names = new Set(['main', ...sessions.keys()]);
  try {
    const output = execFileSync('tmux', ['list-sessions', '-F', '#S'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    output.split('\n').map((name) => name.trim()).filter((name) => sessionRegex.test(name)).forEach((name) => names.add(name));
  } catch {
    // tmux may not be running yet; main remains available.
  }
  const ordered = mergeSessionOrder([...names].sort());
  const meta = loadSessionMeta();
  let changed = false;
  ordered.forEach((name) => {
    if (!meta[name]) {
      meta[name] = { createdAt: new Date().toISOString(), lastUsedAt: '', creator: process.env.SUDO_USER || process.env.USER || process.env.LOGNAME || '', summary: '' };
      changed = true;
    }
    const capture = getSessionCapture(name, 60);
    const summary = summarizeCapture(capture);
    const prompt = extractPrompt(capture);
    if (summary && meta[name].summary !== summary) {
      meta[name].summary = summary;
      changed = true;
    }
    if (prompt && meta[name].creator !== prompt) {
      meta[name].creator = prompt;
      changed = true;
    }
  });
  if (changed) {
    saveSessionMeta(meta);
  }
  return ordered;
}

function deleteTmuxSession(name) {
  try {
    execFileSync('tmux', ['has-session', '-t', name], { stdio: 'ignore' });
  } catch {
    return false;
  }
  execFileSync('tmux', ['kill-session', '-t', name], { stdio: 'ignore' });
  return true;
}

function deleteSession(name) {
  disconnectSession(name);
  deleteTmuxSession(name);
  removeSessionFromOrder(name);
  removeSessionMeta(name);
}

function getSessionDetails(sortBy = 'name', sortDir = 'asc') {
  const names = getAvailableSessions();
  const meta = loadSessionMeta();
  const items = names.map((name) => {
    const capture = getSessionCapture(name, 400);
    return {
      name,
      createdAt: meta[name]?.createdAt || '',
      lastUsedAt: meta[name]?.lastUsedAt || '',
      creator: meta[name]?.creator || '',
      summary: meta[name]?.summary || '',
      content: capture,
    };
  });
  const sorters = {
    name: (a, b) => a.name.localeCompare(b.name),
    createdAt: (a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''),
    lastUsedAt: (a, b) => (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''),
  };
  const sorted = items.sort(sorters[sortBy] || sorters.name);
  return sortDir === 'desc' ? sorted.reverse() : sorted;
}

function renderSortLink(label, field, currentField, currentDir, selectedName) {
  const nextDir = currentField === field && currentDir === 'asc' ? 'desc' : 'asc';
  const arrow = currentField === field ? (currentDir === 'asc' ? ' ↑' : ' ↓') : '';
  return `<a class="sort-link${currentField === field ? ' active' : ''}" href="${publicBase}?selected=${encodeURIComponent(selectedName)}&sort=${encodeURIComponent(field)}&dir=${encodeURIComponent(nextDir)}">${label}${arrow}</a>`;
}

function sendHtml(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function firstSentence(text) {
  const clean = text.replace(/\r/g, '').trim();
  if (!clean) {
    return '';
  }
  const firstLine = clean.split('\n').map((line) => line.trim()).find(Boolean) || '';
  const sentence = firstLine.split(/(?<=[。！？.!?])\s+/)[0] || firstLine;
  return sentence.slice(0, 160);
}

function stripMarkdownNoise(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[[^\]]+\]\([^)]*\)/g, '$1')
    .replace(/[#>*`_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderInlineMarkdown(text) {
  return escapeHtml(text)
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderMarkdownDocument(content) {
  const lines = content.replace(/\r/g, '').split('\n');
  const html = [];
  let inCode = false;
  let codeLines = [];
  let codeLang = '';
  let inList = false;
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      html.push(`<p>${renderInlineMarkdown(paragraph.join(' '))}</p>`);
      paragraph = [];
    }
  };

  const flushList = () => {
    if (inList) {
      html.push('</ul>');
      inList = false;
    }
  };

  const flushCode = () => {
    if (inCode) {
      if (codeLang === 'mermaid') {
        html.push(`<div class="mermaid">${escapeHtml(codeLines.join('\n'))}</div>`);
      } else {
        html.push(`<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      }
      inCode = false;
      codeLines = [];
      codeLang = '';
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (line.startsWith('```')) {
      flushParagraph();
      flushList();
      if (inCode) {
        flushCode();
      } else {
        inCode = true;
        codeLang = line.slice(3).trim().toLowerCase();
      }
      continue;
    }
    if (inCode) {
      codeLines.push(rawLine);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      flushList();
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      flushList();
      html.push(`<h${heading[1].length}>${renderInlineMarkdown(heading[2])}</h${heading[1].length}>`);
      continue;
    }
    const listItem = line.match(/^[-*]\s+(.*)$/);
    if (listItem) {
      flushParagraph();
      if (!inList) {
        html.push('<ul>');
        inList = true;
      }
      html.push(`<li>${renderInlineMarkdown(listItem[1])}</li>`);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }

  flushParagraph();
  flushList();
  flushCode();
  return html.join('\n');
}

function getMarkdownNotes() {
  let files = [];
  try {
    files = fs.readdirSync(notesDir).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
  return files.map((name) => {
    const fullPath = path.join(notesDir, name);
    let content = '';
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      content = '';
    }
    const lines = content.replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
    const heading = lines.find((line) => line.startsWith('# '));
    const summarySource = heading ? heading.replace(/^#\s+/, '') : firstSentence(stripMarkdownNoise(content));
    return { name, summary: summarySource || 'Markdown文档' };
  });
}

function filterMarkdownNotes(items, keyword) {
  const term = (keyword || '').trim().toLowerCase();
  if (!term) {
    return items;
  }
  return items.filter((item) =>
    item.name.toLowerCase().includes(term) || item.summary.toLowerCase().includes(term),
  );
}

function renderPortalPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Mars Console</title>
  <style>
    body { font-family: sans-serif; margin: 0; background: #f5f7fb; color: #222; }
    .wrap { max-width: 920px; margin: 40px auto; padding: 0 20px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
    .card { display: block; padding: 24px; border: 1px solid #d9e2f0; border-radius: 10px; background: #fff; color: inherit; text-decoration: none; }
    .card:hover { border-color: #7aa7e0; background: #f8fbff; }
    .card.disabled { color: #888; background: #fafafa; border-style: dashed; pointer-events: none; }
    .title { font-size: 20px; font-weight: 700; margin-bottom: 8px; }
    .desc { line-height: 1.6; }
    .hero { margin-bottom: 24px; }
    .hero h1 { margin: 0 0 8px; font-size: 36px; }
    .hero p { margin: 0; color: #4a5568; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <h1>🚀 Mars Console</h1>
      <p>文档导航与系统控制面板。</p>
    </div>
    <div class="grid">
      <a class="card" href="/summary">
        <div class="title">📝 内容总结</div>
        <div class="desc">浏览 ~/eds-backup/agent 下的 Markdown 文件和内容提要。</div>
      </a>
      <a class="card" href="/history">
        <div class="title">🗂 工作历史</div>
        <div class="desc">查看 z7015 工作目录中导出的 session 历史。</div>
      </a>
      <a class="card" href="/notes">
        <div class="title">📓 我的笔记</div>
        <div class="desc">打开独立的加密笔记本服务。</div>
      </a>
      <a class="card" href="/netmon/">
        <div class="title">📈 Net Monitor</div>
        <div class="desc">查看实时流量、登录审计、安全警告与开发板上报。</div>
      </a>
      <a class="card" href="/dsh">
        <div class="title">🤖 DeepSeek Harness</div>
        <div class="desc">通过 TLS 访问本机运行的 DSH Web。</div>
      </a>
      <span class="card disabled">
        <div class="title">⚙️ 设置</div>
        <div class="desc">暂未启用。</div>
      </span>
    </div>
  </div>
</body>
</html>`;
}

function renderSummaryPage(keyword = '', selectedName = '') {
  const notes = filterMarkdownNotes(getMarkdownNotes(), keyword);
  const selected = notes.find((item) => item.name === selectedName) || notes[0] || null;
  let selectedContent = '';
  if (selected) {
    try {
      selectedContent = fs.readFileSync(path.join(notesDir, selected.name), 'utf8');
    } catch {
      selectedContent = '';
    }
  }
  const items = notes
    .map((item) => {
      const active = selected && item.name === selected.name ? ' active' : '';
      return `<li class="note-item${active}"><a href="/summary?q=${encodeURIComponent(keyword)}&name=${encodeURIComponent(item.name)}">${escapeHtml(item.name)}</a><div class="note-summary">${escapeHtml(item.summary)}</div></li>`;
    })
    .join('');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>内容总结</title>
  <style>
    html { scroll-behavior: smooth; }
    body { font-family: sans-serif; margin: 0; padding: 0; line-height: 1.6; }
    .page { display: flex; min-height: 100vh; }
    .preview { flex: 1; min-width: 320px; padding: 24px; box-sizing: border-box; overflow: auto; }
    .notes { width: 420px; min-width: 320px; padding: 24px; box-sizing: border-box; overflow: auto; text-align: right; }
    .summary-splitter { width: 10px; cursor: col-resize; background: linear-gradient(to right, #e5e5e5, #cfcfcf, #e5e5e5); border-left: 1px solid #ddd; border-right: 1px solid #ddd; }
    form { display: flex; justify-content: flex-end; gap: 8px; margin: 16px 0 24px; }
    input, button { font-size: 16px; padding: 8px 12px; box-sizing: border-box; }
    button { height: 40px; }
    ul { padding-left: 0; margin: 0; }
    li { list-style: none; margin: 0; }
    a { color: #0b57d0; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .note-item { padding: 10px 12px; border-bottom: 1px solid #eee; text-align: left; }
    .note-item.active { background: #eef6ff; }
    .note-summary { color: #555; margin-top: 4px; text-align: left; }
    .preview .doc { line-height: 1.75; }
    .preview .doc img { max-width: 100%; height: auto; display: block; margin: 12px 0; }
    .preview .doc pre { white-space: pre-wrap; word-break: break-word; background: #f7f7f7; padding: 16px; border-radius: 8px; overflow-x: auto; }
    .preview .doc .mermaid { background: #fff; padding: 16px; border: 1px solid #ddd; border-radius: 8px; overflow-x: auto; }
    .preview .doc code { background: #f1f3f5; padding: 2px 4px; border-radius: 4px; }
    .preview .doc ul { padding-left: 20px; }
    .preview .doc li { list-style: disc; margin: 6px 0; }
    .footer { display: flex; justify-content: flex-end; gap: 16px; margin: 32px 0 0; }
    .icon-link { font-size: 24px; text-decoration: none; }
  </style>
</head>
<body>
  <div id="top"></div>
  <div class="page">
    <main class="preview">
      <p><a href="/">⌂ 返回入口</a></p>
      <h1>${escapeHtml(selected?.name || '内容总结')}</h1>
      <p>${escapeHtml(selected?.summary || 'Markdown文档')}</p>
      <div class="doc">${selectedContent ? renderMarkdownDocument(selectedContent) : '<p>选择右侧 Markdown 文件查看内容。</p>'}</div>
      <div class="footer">
        <a class="icon-link" href="/" title="返回入口">⌂</a>
        <a class="icon-link" href="#top" title="回到顶部">↑</a>
      </div>
    </main>
    <div class="summary-splitter" id="summary-splitter" role="separator" aria-orientation="vertical" aria-label="调整内容总结左右面板宽度"></div>
    <aside class="notes">
      <h1>内容总结</h1>
      <form method="GET" action="/summary">
        <input name="q" placeholder="搜索关键词" value="${escapeHtml(keyword)}" />
        <button type="submit">搜索</button>
        <a href="/summary" style="display:inline-flex;align-items:center;justify-content:center;height:40px;padding:0 12px;border:1px solid #ccc;border-radius:4px;color:#333;text-decoration:none;">清除</a>
      </form>
      <ul>${items || '<li>未找到 Markdown 文件</li>'}</ul>
    </aside>
  </div>
  <script type="module">
    import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
    mermaid.initialize({ startOnLoad: true, securityLevel: 'loose' });
  </script>
  <script>
    const notesPanel = document.querySelector('.notes');
    const summarySplitter = document.getElementById('summary-splitter');
    const summaryWidthKey = 'wetty-summary-width';
    const savedSummaryWidth = parseInt(localStorage.getItem(summaryWidthKey) || '', 10);
    if (Number.isFinite(savedSummaryWidth)) {
      notesPanel.style.width = savedSummaryWidth + 'px';
    }
    let summaryDragging = false;
    summarySplitter.addEventListener('mousedown', () => {
      summaryDragging = true;
      document.body.style.userSelect = 'none';
    });
    window.addEventListener('mousemove', (event) => {
      if (!summaryDragging) {
        return;
      }
      const nextWidth = Math.min(Math.max(window.innerWidth - event.clientX, 320), 760);
      notesPanel.style.width = nextWidth + 'px';
      localStorage.setItem(summaryWidthKey, String(nextWidth));
    });
    window.addEventListener('mouseup', () => {
      summaryDragging = false;
      document.body.style.userSelect = '';
    });
  </script>
</body>
</html>`;
}

function renderSummaryFilePage(name) {
  const safeName = path.basename(name);
  const fullPath = path.join(notesDir, safeName);
  let content = '';
  try {
    content = fs.readFileSync(fullPath, 'utf8');
  } catch {
    return '<h1>Not Found</h1>';
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(safeName)}</title>
  <style>
    body { font-family: sans-serif; max-width: 1000px; margin: 32px auto; padding: 0 20px; }
    pre { white-space: pre-wrap; word-break: break-word; background: #f7f7f7; padding: 16px; border-radius: 8px; }
    a { color: #0b57d0; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <p><a href="/summary">← 返回内容总结</a></p>
  <h1>${escapeHtml(safeName)}</h1>
  <pre>${escapeHtml(content)}</pre>
</body>
</html>`;
}

function renderIndex(selectedName = 'main', sortBy = 'name', sortDir = 'asc') {
  const details = getSessionDetails(sortBy, sortDir);
  const selected = details.find((item) => item.name === selectedName) || details[0] || {
    name: '', createdAt: '', lastUsedAt: '', summary: '', content: '',
  };
  const items = details
    .map((item) => {
      const active = item.name === selected.name ? ' active' : '';
      return `<li class="session-item${active}" data-session="${escapeHtml(item.name)}"><label><input type="checkbox" class="session-check" value="${escapeHtml(item.name)}"></label><a class="session-link" href="${publicBase}?selected=${encodeURIComponent(item.name)}&sort=${encodeURIComponent(sortBy)}&dir=${encodeURIComponent(sortDir)}" data-session="${escapeHtml(item.name)}">${escapeHtml(item.name)}</a><div class="session-meta"><div class="creator">${escapeHtml(item.creator || '-')}</div></div><div class="date-cell">${escapeHtml(formatTime(item.createdAt))}</div><div class="date-cell">${escapeHtml(formatTime(item.lastUsedAt))}</div></li>`;
    })
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>Wetty Sessions</title>
  <style>
    body { font-family: sans-serif; margin: 0; padding: 0; }
    .layout { display: flex; min-height: 100vh; }
    .sidebar { width: 720px; min-width: 420px; max-width: 788px; padding: 20px; box-sizing: border-box; overflow: auto; }
    .splitter { width: 10px; cursor: col-resize; background: linear-gradient(to right, #e5e5e5, #cfcfcf, #e5e5e5); border-left: 1px solid #ddd; border-right: 1px solid #ddd; }
    .content { flex: 1; min-width: 320px; padding: 20px; box-sizing: border-box; overflow: auto; }
    input, button { font-size: 16px; padding: 8px 12px; min-height: 40px; box-sizing: border-box; }
    button { height: 40px; }
    textarea { width: 100%; min-height: 420px; font: 13px/1.5 monospace; box-sizing: border-box; }
    fieldset { margin: 16px 0; }
    form { margin: 0; }
    #create-form { display: flex; align-items: flex-end; gap: 8px; flex-wrap: wrap; }
    #create-form p { width: 100%; margin: 0 0 8px; }
    ul { line-height: 1.5; padding-left: 0; margin: 0; }
    .session-list { border: 1px solid #ddd; border-top: 0; }
    .session-item { list-style: none; display: grid; grid-template-columns: 28px 140px minmax(110px, 130px) minmax(165px, 180px) minmax(165px, 180px); gap: 12px; align-items: center; justify-items: start; padding: 10px 8px; border-bottom: 1px solid #eee; }
    .session-item:hover { background: #f8fbff; }
    .session-item.active { background: #eef6ff; }
    .session-link { min-width: 100px; color: #0b57d0; text-decoration: none; display: inline-block; padding-top: 1px; }
    .session-link:hover { text-decoration: underline; }
    .session-check { margin: 2px 0 0; vertical-align: top; }
    .session-meta { font-size: 13px; color: #444; min-width: 0; }
    .creator { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .date-cell { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .toolbar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
    .actions { margin-top: 12px; display: flex; gap: 8px; }
    .list-header { display: grid; grid-template-columns: 28px 140px minmax(110px, 130px) minmax(165px, 180px) minmax(165px, 180px); gap: 12px; align-items: center; padding: 8px; border: 1px solid #ddd; font-weight: 600; background: #f7f7f7; position: sticky; top: 0; z-index: 1; }
    .sort-link { color: #333; text-decoration: none; }
    .sort-link.active { color: #0b57d0; }
    .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  </style>
</head>
<body>
  <div class="layout">
    <aside class="sidebar">
      <h1>Wetty Sessions</h1>
      <form id="create-form" method="GET" action="${publicBase}/open">
        <p>创建新 session：</p>
        <input name="name" type="search" placeholder="main / session-indigo" pattern="[A-Za-z0-9_-]{1,32}" autocapitalize="off" autocorrect="off" spellcheck="false" data-lpignore="true" required />
        <button type="submit">创建并打开</button>
      </form>
      <fieldset>
        <legend>打开方式</legend>
        <label><input type="radio" name="open-mode" value="new" checked> 新标签页（默认）</label>
        <label><input type="radio" name="open-mode" value="same"> 当前页面</label>
      </fieldset>
      <div class="toolbar">
        <button type="button" id="delete-selected">删除</button>
        <button type="button" id="refresh-list">刷新</button>
      </div>
      <div class="list-header">
        <span></span>
        ${renderSortLink('名称', 'name', sortBy, sortDir, selected.name || 'main')}
        <span>提示符</span>
        ${renderSortLink('创建日期', 'createdAt', sortBy, sortDir, selected.name || 'main')}
        ${renderSortLink('最近使用', 'lastUsedAt', sortBy, sortDir, selected.name || 'main')}
      </div>
      <ul class="session-list">${items || '<li>暂无，首次打开会自动创建</li>'}</ul>
    </aside>
    <div class="splitter" id="splitter" role="separator" aria-orientation="vertical" aria-label="调整左右面板宽度"></div>
    <main class="content">
      <h2 id="detail-title">${escapeHtml(selected.name || '未选择 session')}</h2>
      <p>创建日期：${escapeHtml(formatTime(selected.createdAt))}</p>
      <p>最近使用：${escapeHtml(formatTime(selected.lastUsedAt))}</p>
      <p>提示符：${escapeHtml(selected.creator || '-')}</p>
      <textarea id="session-content" readonly>${escapeHtml(selected.content || '')}</textarea>
      <div class="actions">
        <button type="button" id="open-current" ${selected.name ? '' : 'disabled'}>打开</button>
        <button type="button" id="delete-current" ${selected.name && selected.name !== 'main' ? '' : 'disabled'}>删除</button>
      </div>
    </main>
  </div>
  <script>
    const modeKey = 'wetty-open-mode';
    const activeKey = 'wetty-active-session';
    const modeInputs = [...document.querySelectorAll('input[name="open-mode"]')];
    const savedMode = localStorage.getItem(modeKey) || 'new';
    modeInputs.forEach((input) => {
      input.checked = input.value === savedMode;
      input.addEventListener('change', () => localStorage.setItem(modeKey, input.value));
    });
    async function openSession(event, name, url) {
      event.preventDefault();
      const mode = document.querySelector('input[name="open-mode"]:checked').value;
      const oldName = localStorage.getItem(activeKey);
      if (mode === 'same' && oldName && oldName !== name) {
        if (!window.confirm('当前 session「' + oldName + '」将断开，是否继续？')) {
          return;
        }
        await fetch('${publicBase}/disconnect?name=' + encodeURIComponent(oldName), { method: 'POST', credentials: 'same-origin' });
      }
      localStorage.setItem(activeKey, name);
      if (mode === 'new') {
        window.open(url, '_blank', 'noopener');
      } else {
        window.location.assign(url);
      }
    }
    document.querySelectorAll('.session-link').forEach((link) => {
      link.addEventListener('click', (event) => openSession(event, link.dataset.session, link.href));
    });
    async function refreshPage() {
      window.location.reload();
    }
    function currentSelectedName() {
      return document.querySelector('.session-item.active')?.dataset.session || '${escapeHtml(selected.name)}';
    }
    async function deleteOne(name) {
      await fetch('${publicBase}/delete?name=' + encodeURIComponent(name), { method: 'POST', credentials: 'same-origin' });
      if (localStorage.getItem(activeKey) === name) {
        localStorage.removeItem(activeKey);
      }
    }
    document.getElementById('delete-current')?.addEventListener('click', async () => {
      const name = currentSelectedName();
      if (!name || !window.confirm('确认删除 session「' + name + '」及其所有内容吗？')) {
        return;
      }
      await deleteOne(name);
      refreshPage();
    });
    document.getElementById('delete-selected')?.addEventListener('click', async () => {
      const names = [...document.querySelectorAll('.session-check:checked')].map((input) => input.value).filter((name) => name !== 'main');
      if (!names.length) {
        window.alert('请先选择要删除的 session');
        return;
      }
      if (!window.confirm('确认批量删除 ' + names.length + ' 个 session 吗？')) {
        return;
      }
      for (const name of names) {
        await deleteOne(name);
      }
      refreshPage();
    });
    document.getElementById('open-current')?.addEventListener('click', (event) => {
      const name = currentSelectedName();
      if (!name) {
        return;
      }
      openSession(event, name, '${publicBase}/session/' + encodeURIComponent(name));
    });
    document.getElementById('create-form').addEventListener('submit', (event) => {
      const input = event.currentTarget.elements.name;
      openSession(event, input.value, '${publicBase}/session/' + encodeURIComponent(input.value));
    });
    const sidebar = document.querySelector('.sidebar');
    const splitter = document.getElementById('splitter');
    const widthKey = 'wetty-sidebar-width';
    const savedWidth = parseInt(localStorage.getItem(widthKey) || '', 10);
    if (Number.isFinite(savedWidth)) {
      sidebar.style.width = savedWidth + 'px';
    }
    let dragging = false;
    splitter.addEventListener('mousedown', () => {
      dragging = true;
      document.body.style.userSelect = 'none';
    });
    window.addEventListener('mousemove', (event) => {
      if (!dragging) {
        return;
      }
      const nextWidth = Math.min(Math.max(event.clientX, 420), 788, window.innerWidth - 320);
      sidebar.style.width = nextWidth + 'px';
      localStorage.setItem(widthKey, String(nextWidth));
    });
    window.addEventListener('mouseup', () => {
      dragging = false;
      document.body.style.userSelect = '';
    });
    document.getElementById('refresh-list')?.addEventListener('click', () => {
      window.location.reload();
    });
  </script>
</body>
</html>`;
}

function parseSessionName(reqUrl) {
  const url = new URL(reqUrl, 'http://127.0.0.1');
  const prefix = `${publicBase}/session/`;
  if (!url.pathname.startsWith(prefix)) {
    return null;
  }
  const rest = url.pathname.slice(prefix.length);
  const [encodedName] = rest.split('/');
  const name = decodeURIComponent(encodedName || '');
  if (!sessionRegex.test(name)) {
    return null;
  }
  return name;
}

async function handleRequest(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');

  if (url.pathname === '/') {
    return sendHtml(res, 200, renderPortalPage());
  }

  if (url.pathname === '/summary') {
    return sendHtml(res, 200, renderSummaryPage(url.searchParams.get('q') || '', url.searchParams.get('name') || ''));
  }

  if (url.pathname === '/summary/view') {
    const name = url.searchParams.get('name') || '';
    return sendHtml(res, 200, renderSummaryFilePage(name));
  }

  if (url.pathname === '/history') {
    return sendHtml(res, 200, renderWorkHistoryPage(readWorkHistory()));
  }

  if (url.pathname === '/notes') {
    res.writeHead(302, { Location: `https://${req.headers.host?.replace(/:\\d+$/, '') || 'localhost'}:6543/` });
    return res.end();
  }

  if (url.pathname === '/history/refresh') {
    if (req.method !== 'POST') {
      return res.writeHead(405, { Allow: 'POST' }).end();
    }
    const result = refreshWorkHistory();
    return sendHtml(res, result.error ? 500 : 200, renderWorkHistoryPage(result.records, result.message, result.error));
  }

  if (url.pathname === publicBase || url.pathname === `${publicBase}/`) {
    return sendHtml(res, 200, renderIndex(url.searchParams.get('selected') || 'main', url.searchParams.get('sort') || 'name', url.searchParams.get('dir') || 'asc'));
  }

  if (url.pathname === `${publicBase}/open`) {
    const name = url.searchParams.get('name') || '';
    if (!sessionRegex.test(name)) {
      return sendHtml(res, 400, '<h1>Invalid session name</h1>');
    }
    updateSessionMeta(name, { lastUsedAt: new Date().toISOString() });
    return res.writeHead(302, { Location: `${publicBase}/session/${encodeURIComponent(name)}` }).end();
  }

  if (url.pathname === `${publicBase}/disconnect`) {
    if (req.method !== 'POST') {
      return res.writeHead(405, { Allow: 'POST' }).end();
    }
    const name = url.searchParams.get('name') || '';
    if (!sessionRegex.test(name)) {
      return res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid session name');
    }
    disconnectSession(name);
    return res.writeHead(204).end();
  }

  if (url.pathname === `${publicBase}/delete`) {
    if (req.method !== 'POST') {
      return res.writeHead(405, { Allow: 'POST' }).end();
    }
    const name = url.searchParams.get('name') || '';
    if (!sessionRegex.test(name) || name === 'main') {
      return res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid session name');
    }
    deleteSession(name);
    return res.writeHead(204).end();
  }

  if (url.pathname === `${publicBase}/reorder`) {
    if (req.method !== 'POST') {
      return res.writeHead(405, { Allow: 'POST' }).end();
    }
    const name = url.searchParams.get('name') || '';
    const direction = url.searchParams.get('direction') || '';
    if (!sessionRegex.test(name) || !['up', 'down'].includes(direction)) {
      return res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid reorder request');
    }
    moveSession(name, direction);
    return res.writeHead(204).end();
  }

  const sessionName = parseSessionName(req.url);
  if (!sessionName) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }

  let record;
  try {
    record = ensureSession(sessionName);
    updateSessionMeta(sessionName, { lastUsedAt: new Date().toISOString(), summary: summarizeCapture(getSessionCapture(sessionName, 60)) });
    await record.ready;
  } catch (error) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(error.message);
  }

  proxy.web(req, res, { target: `http://${host}:${record.port}` }, () => {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Gateway');
  });
}

const server = http.createServer(handleRequest);

server.on('upgrade', async (req, socket, head) => {
  const sessionName = parseSessionName(req.url || '');
  if (!sessionName) {
    socket.destroy();
    return;
  }

  let record;
  try {
    record = ensureSession(sessionName);
    await record.ready;
  } catch {
    socket.destroy();
    return;
  }

  proxy.ws(req, socket, head, { target: `http://${host}:${record.port}` });
});

server.listen(routerPort, host, () => {
  console.log(`Session router listening on http://${host}:${routerPort}${publicBase}`);
});
