'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const config = {
  host: process.env.MYNOTES_HOST || '0.0.0.0',
  port: Number.parseInt(process.env.MYNOTES_PORT || '6543', 10),
  dataDir: process.env.MYNOTES_DATA_DIR || '/var/lib/mynotes',
  keyFile: process.env.MYNOTES_KEY_FILE || '/etc/mynotes/master.key',
  certFile: process.env.MYNOTES_TLS_CERT || '/etc/mynotes/tls/mynotes.crt',
  certKeyFile: process.env.MYNOTES_TLS_KEY || '/etc/mynotes/tls/mynotes.key',
  pamHelper: process.env.MYNOTES_PAM_HELPER || '/usr/local/libexec/mynotes-pam-auth',
  developmentHttp: process.env.MYNOTES_HTTP === '1',
  developmentAuth: process.env.MYNOTES_DEV_AUTH === '1',
  sessionIdleMs: Number.parseInt(process.env.MYNOTES_SESSION_IDLE_MS || String(12 * 60 * 60 * 1000), 10),
  sessionMaxMs: Number.parseInt(process.env.MYNOTES_SESSION_MAX_MS || String(7 * 24 * 60 * 60 * 1000), 10),
};

if (config.developmentAuth && !config.developmentHttp) {
  throw new Error('MYNOTES_DEV_AUTH 只能与本地开发 HTTP 模式一起使用');
}
if (config.developmentHttp && !['127.0.0.1', 'localhost', '::1'].includes(config.host)) {
  throw new Error('开发 HTTP 模式只能绑定 localhost');
}

const USERNAME = /^[a-z_][a-z0-9_-]{0,31}$/;
const ID = /^[a-f0-9-]{36}$/;
const sessions = new Map();
const failedLogins = new Map();

function secureEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function ensureDirectory(dir, mode = 0o700) {
  // /etc/mynotes is deliberately root-owned. The service account must be
  // able to read the key file but must never attempt to change the parent
  // directory's permissions on every startup.
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode });
    fs.chmodSync(dir, mode);
  }
}

function loadKey() {
  ensureDirectory(path.dirname(config.keyFile));
  if (!fs.existsSync(config.keyFile)) {
    if (!config.developmentHttp) {
      throw new Error(`找不到数据库密钥：${config.keyFile}`);
    }
    fs.writeFileSync(config.keyFile, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  }
  const hex = fs.readFileSync(config.keyFile, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/i.test(hex)) {
    throw new Error('数据库密钥格式无效，需要 32 字节十六进制密钥');
  }
  return Buffer.from(hex, 'hex');
}

class EncryptedStore {
  constructor(file, key) {
    this.file = file;
    this.key = key;
    this.data = { version: 1, nodes: [] };
  }

  load() {
    ensureDirectory(path.dirname(this.file));
    if (!fs.existsSync(this.file)) {
      this.save();
      return;
    }
    const envelope = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (envelope.version !== 1 || !envelope.iv || !envelope.tag || !envelope.data) {
      throw new Error('加密数据库文件格式无效');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const decoded = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]);
    const data = JSON.parse(decoded.toString('utf8'));
    if (!Array.isArray(data.nodes)) {
      throw new Error('加密数据库内容无效');
    }
    this.data = data;
  }

  save() {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(this.data), 'utf8'), cipher.final()]);
    const envelope = JSON.stringify({ version: 1, cipher: 'AES-256-GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
    const temp = `${this.file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(temp, envelope, { mode: 0o600 });
    fs.renameSync(temp, this.file);
    fs.chmodSync(this.file, 0o600);
  }
}

const store = new EncryptedStore(path.join(config.dataDir, 'notes.db'), loadKey());
store.load();

function nodeDepth(node, byId) {
  let level = 1;
  let current = node;
  const seen = new Set([node.id]);
  while (current.parentId) {
    current = byId.get(current.parentId);
    if (!current || seen.has(current.id)) throw new Error('笔记树数据已损坏');
    seen.add(current.id);
    level += 1;
  }
  return level;
}

function activeNodes(owner) {
  return store.data.nodes.filter((node) => node.owner === owner && !node.deletedAt);
}

function ownedNode(owner, id) {
  if (!ID.test(id || '')) return null;
  return activeNodes(owner).find((node) => node.id === id) || null;
}

function validateTitle(title) {
  const result = String(title || '').trim();
  if (!result || result.length > 120) throw new Error('标题长度应为 1–120 个字符');
  return result;
}

function validateContent(content) {
  const result = String(content || '');
  if (result.length > 1024 * 1024) throw new Error('单篇笔记最多 1 MiB');
  return result;
}

function getTree(owner) {
  const nodes = activeNodes(owner).map((node) => ({ ...node }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  for (const node of nodes) node.depth = nodeDepth(node, byId);
  return nodes.sort((a, b) => a.sort - b.sort || a.createdAt.localeCompare(b.createdAt));
}

function addNode(owner, payload) {
  const type = payload.type;
  if (!['folder', 'note'].includes(type)) throw new Error('节点类型无效');
  const parentId = payload.parentId || null;
  let depth = 1;
  if (parentId) {
    const parent = ownedNode(owner, parentId);
    if (!parent || parent.type !== 'folder') throw new Error('目标目录不存在');
    const tree = activeNodes(owner);
    depth = nodeDepth(parent, new Map(tree.map((node) => [node.id, node]))) + 1;
  }
  if (depth > 3 || (type === 'folder' && depth > 2)) throw new Error('目录最多两层，笔记树最多三层');
  const siblingCount = activeNodes(owner).filter((node) => node.parentId === parentId).length;
  const now = new Date().toISOString();
  const node = { id: crypto.randomUUID(), owner, parentId, type, title: validateTitle(payload.title), content: type === 'note' ? '' : undefined, sort: siblingCount + 1, createdAt: now, updatedAt: now };
  store.data.nodes.push(node);
  store.save();
  return node;
}

function updateNode(owner, id, payload) {
  const node = ownedNode(owner, id);
  if (!node) throw new Error('笔记不存在');
  if (Object.hasOwn(payload, 'title')) node.title = validateTitle(payload.title);
  if (node.type === 'note' && Object.hasOwn(payload, 'content')) node.content = validateContent(payload.content);
  node.updatedAt = new Date().toISOString();
  store.save();
  return node;
}

function copyNode(owner, id, session) {
  const node = ownedNode(owner, id);
  if (!node || node.type !== 'note') throw new Error('只能复制叶子笔记');
  session.clipboard = { title: node.title, content: node.content || '' };
}

function pasteNode(owner, parentId, session) {
  if (!session.clipboard) throw new Error('剪贴板为空');
  const pasted = addNode(owner, { type: 'note', parentId: parentId || null, title: `${session.clipboard.title}（副本）` });
  pasted.content = session.clipboard.content;
  pasted.updatedAt = new Date().toISOString();
  store.save();
  return pasted;
}

function moveNode(owner, id, parentId) {
  const node = ownedNode(owner, id);
  if (!node || node.type !== 'note') throw new Error('只能移动叶子笔记');
  let depth = 1;
  if (parentId) {
    const parent = ownedNode(owner, parentId);
    if (!parent || parent.type !== 'folder') throw new Error('目标目录不存在');
    depth = nodeDepth(parent, new Map(activeNodes(owner).map((item) => [item.id, item]))) + 1;
  }
  if (depth > 3) throw new Error('移动后会超过三层限制');
  node.parentId = parentId || null;
  node.sort = activeNodes(owner).filter((item) => item.parentId === node.parentId).length + 1;
  node.updatedAt = new Date().toISOString();
  store.save();
}

function deleteNode(owner, id) {
  const node = ownedNode(owner, id);
  if (!node || node.type !== 'note') throw new Error('只能删除叶子笔记');
  node.deletedAt = new Date().toISOString();
  node.updatedAt = node.deletedAt;
  store.save();
}

function parseCookies(req) {
  return (req.headers.cookie || '').split(';').reduce((all, item) => {
    const index = item.indexOf('=');
    if (index > 0) all[item.slice(0, index).trim()] = decodeURIComponent(item.slice(index + 1).trim());
    return all;
  }, {});
}

function createSession(user) {
  const id = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const session = { id, user: user.name, admin: user.admin, csrf: crypto.randomBytes(24).toString('base64url'), createdAt: now, lastSeenAt: now, clipboard: null };
  sessions.set(id, session);
  return session;
}

function currentSession(req) {
  const id = parseCookies(req).mynotes_session;
  const session = id && sessions.get(id);
  if (!session) return null;
  const now = Date.now();
  if (now - session.lastSeenAt > config.sessionIdleMs || now - session.createdAt > config.sessionMaxMs) {
    sessions.delete(id);
    return null;
  }
  session.lastSeenAt = now;
  return session;
}

function setSessionCookie(res, session) {
  const attrs = [`mynotes_session=${encodeURIComponent(session.id)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(config.sessionMaxMs / 1000)}`];
  if (!config.developmentHttp) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'mynotes_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function authenticateWithPam(username, password) {
  if (!USERNAME.test(username) || !password || password.length > 1024) return Promise.resolve(null);
  if (config.developmentAuth) {
    const expected = process.env.MYNOTES_DEV_PASSWORD || 'demo';
    return Promise.resolve(secureEqual(password, expected) ? { name: username, admin: username === 'admin' } : null);
  }
  return new Promise((resolve) => {
    const child = spawn(config.pamHelper, [username], { stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) return finish(null);
      const matched = /^OK\s+(admin|user)\s*$/m.exec(output);
      finish(matched ? { name: username, admin: matched[1] === 'admin' } : null);
    });
    child.stdin.end(`${password}\n`);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1100000) reject(new Error('请求内容过大'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  const raw = await readBody(req);
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new Error('JSON 格式无效'); }
}

function sendJson(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendHtml(res, code, html) {
  res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'" });
  res.end(html);
}

function requireSession(req, res, write = false) {
  const session = currentSession(req);
  if (!session) { sendJson(res, 401, { error: '请先登录' }); return null; }
  if (write && !secureEqual(req.headers['x-csrf-token'] || '', session.csrf)) { sendJson(res, 403, { error: '请求校验失败' }); return null; }
  return session;
}

function loginPage(message = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登录 · 我的笔记</title><link rel="stylesheet" href="/app.css"></head><body class="login"><main class="login-card"><h1>📓 我的笔记</h1><p>使用你的 Linux 笔记用户登录。</p>${message ? `<p class="error">${escapeHtml(message)}</p>` : ''}<form method="post" action="/login"><label>用户名<input name="username" autocomplete="username" required pattern="[a-z_][a-z0-9_-]{0,31}"></label><label>密码<input type="password" name="password" autocomplete="current-password" required></label><button type="submit">登录</button></form></main></body></html>`;
}

function appPage(session) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>我的笔记</title><link rel="stylesheet" href="/app.css"></head><body><div id="app" data-csrf="${escapeHtml(session.csrf)}" data-user="${escapeHtml(session.user)}" data-admin="${session.admin ? '1' : '0'}"><header><strong>📓 我的笔记</strong><span id="status">正在加载…</span><span class="account">${escapeHtml(session.user)}${session.admin ? ' · 管理员' : ''} <form action="/logout" method="post"><button class="link" type="submit">退出</button></form></span></header><main class="layout"><aside><div class="tree-actions"><button id="new-folder">＋目录</button><button id="new-note">＋笔记</button></div><div id="tree" role="tree"></div><div class="tree-actions secondary"><button id="copy-note">复制</button><button id="paste-note">粘贴</button><button id="move-note">移动</button><button id="delete-note" class="danger">删除</button></div></aside><section class="editor"><div id="empty" class="empty">从左侧选择笔记，或新建一篇笔记。</div><div id="note-editor" hidden><label>标题<input id="title" maxlength="120"></label><label class="content-label">内容<textarea id="content" maxlength="1048576" placeholder="在这里记录内容…"></textarea></label><p class="hint">自动保存 · 纯文本内容会被加密保存到服务器。</p></div></section></main></div><script src="/app.js"></script></body></html>`;
}

const css = `:root{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#172033;background:#f5f7fb}*{box-sizing:border-box}body{margin:0}button,input,textarea{font:inherit}button{border:1px solid #9ab1d0;background:#fff;border-radius:7px;padding:7px 10px;cursor:pointer}button:hover{background:#edf4ff}button.danger{color:#a32323;border-color:#e0aaaa}.login{min-height:100vh;display:grid;place-items:center}.login-card{width:min(390px,calc(100% - 32px));padding:30px;border:1px solid #d9e2f0;border-radius:13px;background:#fff;box-shadow:0 8px 30px #17203314}.login h1{margin:0 0 8px}.login label,.editor label{display:grid;gap:6px;margin:15px 0}.login input,.editor input,.editor textarea{border:1px solid #b9c8dd;border-radius:7px;padding:9px;width:100%}.login button{width:100%;color:#fff;background:#2869ad;border-color:#2869ad}.error{color:#a32323;background:#fff2f2;padding:8px;border-radius:6px}header{height:58px;display:flex;align-items:center;gap:18px;padding:0 18px;background:#fff;border-bottom:1px solid #d9e2f0}header strong{font-size:19px}#status{font-size:13px;color:#607086}.account{margin-left:auto;display:flex;gap:9px;align-items:center}.account form{margin:0}.link{border:0;padding:0;color:#2869ad}.layout{display:grid;grid-template-columns:minmax(260px,340px) 1fr;height:calc(100vh - 58px)}aside{padding:14px;border-right:1px solid #d9e2f0;background:#fff;overflow:auto}.tree-actions{display:flex;gap:7px;margin-bottom:10px}.tree-actions.secondary{margin-top:14px;flex-wrap:wrap}.tree-actions button{font-size:13px;padding:6px 8px}.secondary{border-top:1px solid #e4eaf3;padding-top:14px}.tree-item{display:flex;width:100%;align-items:center;gap:6px;border:0;border-radius:6px;text-align:left;padding:7px 8px;background:transparent}.tree-item:hover{background:#edf4ff}.tree-item.selected{background:#dcecff;color:#124f88}.tree-item .kind{width:18px}.tree-item .name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.editor{padding:24px;overflow:auto;background:#f9fbfe}.editor>div{max-width:900px;margin:auto}.content-label{height:calc(100vh - 190px)}textarea{height:100%;resize:none;line-height:1.55}.hint{font-size:13px;color:#607086}.empty{color:#607086;text-align:center;padding-top:15vh}@media(max-width:720px){.layout{grid-template-columns:1fr;grid-template-rows:42vh 1fr}aside{border-right:0;border-bottom:1px solid #d9e2f0}.content-label{height:35vh}header{gap:8px;padding:0 10px}.account{font-size:13px}}`;

const clientJs = `(() => {
  const app = document.getElementById('app'); const csrf = app.dataset.csrf;
  let nodes = [], selectedId = null, clipboard = false, saveTimer = null;
  const $ = (id) => document.getElementById(id); const status = $('status');
  const api = async (url, options = {}) => { const res = await fetch(url, {...options, headers:{'Content-Type':'application/json','X-CSRF-Token':csrf,...(options.headers||{})}}); const body = await res.json().catch(()=>({})); if(!res.ok) throw new Error(body.error || '操作失败'); return body; };
  const selected = () => nodes.find(n => n.id === selectedId);
  function setStatus(text, error=false){ status.textContent=text; status.style.color=error?'#a32323':''; }
  function render(){ const tree=$('tree'); tree.textContent=''; const children = new Map(); nodes.forEach(n=>{const key=n.parentId||'root'; const arr=children.get(key)||[];arr.push(n);children.set(key,arr)}); const add=(parent, depth)=>{(children.get(parent)||[]).forEach(n=>{const item=document.createElement('button');item.className='tree-item'+(n.id===selectedId?' selected':'');item.style.paddingLeft=(8+depth*18)+'px';item.dataset.id=n.id;item.innerHTML='<span class="kind"></span><span class="name"></span>';item.querySelector('.kind').textContent=n.type==='folder'?'📁':'📝';item.querySelector('.name').textContent=n.title;item.onclick=()=>{selectedId=n.id;render();showSelected()};tree.append(item);add(n.id,depth+1)})}; add('root',0); }
  function showSelected(){const note=selected(); const editor=$('note-editor'); if(!note||note.type!=='note'){$('empty').hidden=false;editor.hidden=true;return;} $('empty').hidden=true;editor.hidden=false;$('title').value=note.title;$('content').value=note.content||''; }
  async function refresh(){ const data=await api('/api/tree');nodes=data.nodes;if(selectedId&&!selected())selectedId=null;render();showSelected();setStatus('已保存'); }
  async function create(type){ const parent=selected(); let parentId=null;if(parent){ parentId=parent.type==='folder'?parent.id:parent.parentId; } const title=prompt(type==='folder'?'目录名称：':'笔记标题：',type==='folder'?'新目录':'未命名笔记');if(title===null)return;try{const out=await api('/api/nodes',{method:'POST',body:JSON.stringify({type,parentId,title})});selectedId=out.node.id;await refresh();}catch(e){alert(e.message)} }
  async function save(){const note=selected();if(!note||note.type!=='note')return;setStatus('正在保存…');try{const out=await api('/api/nodes/'+note.id,{method:'PUT',body:JSON.stringify({title:$('title').value,content:$('content').value})});Object.assign(note,out.node);render();setStatus('已保存');}catch(e){setStatus(e.message,true)} }
  $('new-folder').onclick=()=>create('folder');$('new-note').onclick=()=>create('note');
  $('title').oninput=$('content').oninput=()=>{clearTimeout(saveTimer);setStatus('尚未保存');saveTimer=setTimeout(save,650)};
  $('copy-note').onclick=async()=>{const n=selected();if(!n||n.type!=='note')return alert('请选择一篇叶子笔记。');try{await api('/api/nodes/'+n.id+'/copy',{method:'POST'});clipboard=true;setStatus('已复制，可选择目录后粘贴');}catch(e){alert(e.message)}};
  $('paste-note').onclick=async()=>{if(!clipboard)return alert('请先复制一篇笔记。');const n=selected();const parentId=n?(n.type==='folder'?n.id:n.parentId):null;try{const out=await api('/api/paste',{method:'POST',body:JSON.stringify({parentId})});selectedId=out.node.id;await refresh()}catch(e){alert(e.message)}};
  $('move-note').onclick=async()=>{const n=selected();if(!n||n.type!=='note')return alert('请选择一篇叶子笔记。');const folders=nodes.filter(x=>x.type==='folder');const choices=['根目录',...folders.map(x=>x.title+' ['+x.id.slice(0,8)+']')].join('\\n');const answer=prompt('输入目标目录的 8 位编号；输入 0 移到根目录：\\n'+choices,'0');if(answer===null)return;const target=answer==='0'||!answer?null:folders.find(x=>x.id.startsWith(answer));if(answer!=='0'&&!target)return alert('找不到目标目录。');try{await api('/api/nodes/'+n.id+'/move',{method:'POST',body:JSON.stringify({parentId:target&&target.id})});await refresh()}catch(e){alert(e.message)}};
  $('delete-note').onclick=async()=>{const n=selected();if(!n||n.type!=='note')return alert('请选择一篇叶子笔记。');if(!confirm('删除“'+n.title+'”？'))return;try{await api('/api/nodes/'+n.id,{method:'DELETE'});selectedId=null;await refresh()}catch(e){alert(e.message)}};
  refresh().catch(e=>setStatus(e.message,true));
})();`;

async function handle(req, res) {
  const url = new URL(req.url, 'https://mynotes.local');
  if (req.method === 'GET' && url.pathname === '/app.css') return sendText(res, 200, css, 'text/css; charset=utf-8');
  if (req.method === 'GET' && url.pathname === '/app.js') return sendText(res, 200, clientJs, 'application/javascript; charset=utf-8');
  if (req.method === 'GET' && url.pathname === '/login') return sendHtml(res, 200, loginPage());
  if (req.method === 'POST' && url.pathname === '/login') {
    const raw = await readBody(req); const fields = new URLSearchParams(raw); const username = (fields.get('username') || '').trim(); const password = fields.get('password') || '';
    const key = `${req.socket.remoteAddress || ''}:${username}`; const failures = failedLogins.get(key) || 0;
    const user = await authenticateWithPam(username, password);
    if (!user) { failedLogins.set(key, failures + 1); await delay(Math.min(2000 + failures * 1000, 30000)); return sendHtml(res, 401, loginPage('用户名、密码或访问权限不正确。')); }
    failedLogins.delete(key); const session = createSession(user); setSessionCookie(res, session); res.writeHead(303, { Location: '/' }); return res.end();
  }
  if (req.method === 'POST' && url.pathname === '/logout') { const session = currentSession(req); if (session) sessions.delete(session.id); clearSessionCookie(res); res.writeHead(303, { Location: '/login' }); return res.end(); }
  if (req.method === 'GET' && url.pathname === '/') { const session = currentSession(req); if (!session) { res.writeHead(303, { Location: '/login' }); return res.end(); } return sendHtml(res, 200, appPage(session)); }
  if (url.pathname === '/api/me' && req.method === 'GET') { const session = requireSession(req, res); if (session) return sendJson(res, 200, { user: session.user, admin: session.admin }); return; }
  if (url.pathname === '/api/tree' && req.method === 'GET') { const session = requireSession(req, res); if (session) return sendJson(res, 200, { nodes: getTree(session.user) }); return; }
  if (url.pathname === '/api/nodes' && req.method === 'POST') { const session = requireSession(req, res, true); if (!session) return; try { return sendJson(res, 201, { node: addNode(session.user, await jsonBody(req)) }); } catch (e) { return sendJson(res, 400, { error: e.message }); } }
  if (url.pathname === '/api/paste' && req.method === 'POST') { const session = requireSession(req, res, true); if (!session) return; try { const body = await jsonBody(req); return sendJson(res, 201, { node: pasteNode(session.user, body.parentId, session) }); } catch (e) { return sendJson(res, 400, { error: e.message }); } }
  const match = /^\/api\/nodes\/([a-f0-9-]{36})(?:\/(copy|move))?$/.exec(url.pathname);
  if (match) {
    const session = requireSession(req, res, req.method !== 'GET'); if (!session) return;
    try {
      if (req.method === 'PUT' && !match[2]) return sendJson(res, 200, { node: updateNode(session.user, match[1], await jsonBody(req)) });
      if (req.method === 'DELETE' && !match[2]) { deleteNode(session.user, match[1]); return sendJson(res, 200, { ok: true }); }
      if (req.method === 'POST' && match[2] === 'copy') { copyNode(session.user, match[1], session); return sendJson(res, 200, { ok: true }); }
      if (req.method === 'POST' && match[2] === 'move') { const body = await jsonBody(req); moveNode(session.user, match[1], body.parentId); return sendJson(res, 200, { ok: true }); }
    } catch (e) { return sendJson(res, 400, { error: e.message }); }
  }
  sendJson(res, 404, { error: '未找到资源' });
}

function sendText(res, code, text, type) { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(text); }

const server = config.developmentHttp ? http.createServer((req, res) => handle(req, res).catch((error) => { console.error(error); sendJson(res, 500, { error: '服务器内部错误' }); })) : https.createServer({ cert: fs.readFileSync(config.certFile), key: fs.readFileSync(config.certKeyFile), minVersion: 'TLSv1.2' }, (req, res) => handle(req, res).catch((error) => { console.error(error); sendJson(res, 500, { error: '服务器内部错误' }); }));
server.listen(config.port, config.host, () => console.log(`MyNotes listening on ${config.developmentHttp ? 'http' : 'https'}://${config.host}:${config.port}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
