// 공장 PC 출력 프로그램: 링크 화면(/print)에서 들어온 현품표 출력 요청을 꺼내 이 PC 프린터로 인쇄
// 사용: node tools/print-agent.mjs          (설정: app\.env.print — KV_REST_API_URL, KV_REST_API_TOKEN, PRINTER)
//       node tools/print-agent.mjs --local  (로컬 확인: http://localhost:3000 의 /api/print?a=pull 사용)
//       node tools/print-agent.mjs --test <job.json> [--paper]  (요청 하나를 PDF로 확인. --paper 일 때만 실제 프린터로)
// 인쇄본은 작업조건 정리\현품표\원격출력\YYYY-MM\ 에 PDF로 남김
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = import.meta.dirname;
const APP = path.join(here, '..');
const OUT_ROOT = path.join(APP, '..', '현품표', '원격출력');
const LOG = path.join(OUT_ROOT, 'agent.log');
fs.mkdirSync(OUT_ROOT, { recursive: true });

// 설정 읽기
const env = {};
const envFile = path.join(APP, '.env.print');
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
  const m = /^\s*([A-Z_]+)\s*=\s*"?(.*?)"?\s*$/.exec(line);
  if (m) env[m[1]] = m[2];
}
const args = process.argv.slice(2);
const LOCAL = args.includes('--local');
const TOFILE = args.includes('--tofile'); // 시험: 종이 대신 PDF 파일로
const PRINTER = env.PRINTER || 'Samsung C51x Series';
const R_URL = env.KV_REST_API_URL, R_TOKEN = env.KV_REST_API_TOKEN;

function log(...a) {
  const line = `[${new Date().toLocaleString('ko-KR')}] ${a.join(' ')}`;
  console.log(line);
  try { fs.appendFileSync(LOG, line + os.EOL); } catch {}
}

async function redis(...cmd) {
  const r = await fetch(R_URL, { method: 'POST', headers: { Authorization: `Bearer ${R_TOKEN}` }, body: JSON.stringify(cmd.map(String)), signal: AbortSignal.timeout(40000) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}

// ── 현품표 그리기 (앱 화면과 같은 label.js) ──
new Function(fs.readFileSync(path.join(APP, 'label.js'), 'utf8'))();
const { LABEL_CSS, labelPagesHTML } = globalThis.GaonLabel;
const LOGO = 'data:image/png;base64,' + fs.readFileSync(path.join(APP, 'logo.png')).toString('base64');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f));
const EDGE_PROFILE = path.join(os.tmpdir(), 'gaon-print-edge'); // 평소 쓰는 Edge와 따로

function jobHTML(job) {
  const c = { name: job.customerName, label: job.label };
  const p = { ...job.product, lcode: job.product.code, lname: job.product.name, lmaterial: job.product.material };
  const opt = { qty: job.qty, date: job.date, count: job.count, small: job.size === '작게', big: job.size === '크게', wide: job.size === '가로형', ru: job.ru };
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>현품표</title><style>body{margin:0}${LABEL_CSS}</style></head><body>${labelPagesHTML(c, p, opt, LOGO)}</body></html>`;
}
const safe = v => String(v || '').replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 40);

async function makePdf(job) {
  const dir = path.join(OUT_ROOT, new Date().toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${job.id}_${safe(job.label.title || job.customerName)}_${safe(job.product.code || job.product.name)}_${safe(job.qty)}_${job.count}장`);
  fs.writeFileSync(base + '.html', jobHTML(job));
  const pdf = base + '.pdf';
  fs.rmSync(pdf, { force: true });
  await run(EDGE, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', '--virtual-time-budget=5000', `--user-data-dir=${EDGE_PROFILE}`, `--print-to-pdf=${pdf}`, 'file:///' + (base + '.html').replace(/\\/g, '/')], { timeout: 60000 });
  for (let i = 0; i < 40 && !fs.existsSync(pdf); i++) await new Promise(r => setTimeout(r, 500));
  if (!fs.existsSync(pdf)) throw new Error('PDF를 만들지 못했어요');
  fs.rmSync(base + '.html', { force: true });
  return pdf;
}

async function printPdf(pdf, toFile) {
  const ps = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'print-pdf.ps1'), '-Pdf', pdf];
  if (toFile) ps.push('-ToFile', pdf.replace(/\.pdf$/i, '_인쇄확인.pdf')); else ps.push('-Printer', PRINTER);
  const { stdout } = await run('powershell.exe', ps, { timeout: 120000 });
  if (!/OK pages=/.test(stdout)) throw new Error('인쇄 오류: ' + stdout.trim().slice(0, 200));
  return stdout.trim();
}

// 상태 알리기
async function setStatus(job, status, msg = '') {
  const v = JSON.stringify({ id: job.id, status, msg, createdAt: job.createdAt, doneAt: Date.now() });
  if (LOCAL) return fetch(`${env.APP_URL || 'http://localhost:3000'}/api/print?a=done`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agent-key': env.AGENT_KEY || '' }, body: JSON.stringify({ id: job.id, status, msg }) });
  await redis('SET', 'print:job:' + job.id, v, 'EX', 604800);
}

async function handle(job, toFile = false) {
  log(`받음 ${job.id} | ${job.label.title} | ${job.product.code} ${job.product.name} | ${job.qty} | ${job.count}장 ${job.size}${job.who ? ' | ' + job.who : ''}`);
  try {
    await setStatus(job, 'printing');
    const pdf = await makePdf(job);
    const r = await printPdf(pdf, toFile);
    await setStatus(job, 'done', PRINTER);
    log(`인쇄 ${job.id} → ${r} | ${pdf}`);
  } catch (e) {
    log(`실패 ${job.id}: ${e.message}`);
    await setStatus(job, 'failed', e.message).catch(() => {});
  }
}

// ── 시험: 요청 하나 바로 인쇄 ──
if (args[0] === '--test') {
  const job = JSON.parse(fs.readFileSync(args[1], 'utf8').replace(/^\uFEFF/, ''));
  job.id ||= 'test-' + Date.now();
  const pdf = await makePdf(job);
  console.log(await printPdf(pdf, !args.includes('--paper')), pdf); // 시험은 기본으로 종이 없이 PDF만 (--paper 일 때만 프린터로)
  process.exit(0);
}

// ── 한 대만 돌게 (이미 켜져 있으면 끝냄) ──
const lock = net.createServer().on('error', () => { console.log('출력 프로그램이 이미 켜져 있어요.'); process.exit(0); });
lock.listen(47231, '127.0.0.1');
await new Promise(r => lock.once('listening', r));

if (!LOCAL && !(R_URL && R_TOKEN)) { log('설정 없음: app\\.env.print 에 KV_REST_API_URL, KV_REST_API_TOKEN 을 넣어 주세요.'); process.exit(1); }
log(`출력 프로그램 시작 | 프린터: ${PRINTER} | ${LOCAL ? '로컬 확인' : 'Redis'}`);

let lastBeat = 0, blocking = true, fails = 0;
// PM 자료(현품표\PM자료\*.md)를 찾기 기능 자료(print:kb)로 올림 — 파일이 바뀌었을 때만 (5분마다 확인)
const PM_DIR = path.join(APP, '..', '현품표', 'PM자료');
let kbSig = '', kbChecked = 0;
async function syncKB() {
  if (LOCAL || Date.now() - kbChecked < 300000) return;
  kbChecked = Date.now();
  const files = fs.existsSync(PM_DIR) ? fs.readdirSync(PM_DIR).filter(f => /\.(md|txt)$/i.test(f)) : [];
  const sig = files.map(f => f + ':' + fs.statSync(path.join(PM_DIR, f)).mtimeMs).join('|');
  if (sig === kbSig) return;
  const kb = { files: {}, updatedAt: new Date().toISOString() };
  for (const f of files) kb.files[f.replace(/\.(md|txt)$/i, '')] = fs.readFileSync(path.join(PM_DIR, f), 'utf8').slice(0, 30000);
  await redis('SET', 'print:kb', JSON.stringify(kb));
  kbSig = sig;
  log(`PM 자료 올림: ${files.join(', ') || '없음'}`);
}

async function beat() {
  if (LOCAL || Date.now() - lastBeat < 30000) return;
  await redis('SET', 'print:agent', JSON.stringify({ at: Date.now(), printer: PRINTER, host: os.hostname() }), 'EX', 120);
  lastBeat = Date.now();
}
async function next() {
  if (LOCAL) {
    const r = await fetch(`${env.APP_URL || 'http://localhost:3000'}/api/print?a=pull&printer=${encodeURIComponent(PRINTER)}`, { headers: { 'x-agent-key': env.AGENT_KEY || '' } });
    const j = await r.json();
    if (!j.job) await new Promise(r => setTimeout(r, 2000));
    return j.job;
  }
  if (blocking) {
    try {
      const r = await redis('BRPOP', 'print:q', 25); // 25초 기다리며 요청이 오면 바로 받음 (명령 1번)
      return r ? JSON.parse(r[1]) : null;
    } catch (e) {
      if (/BRPOP|block|not supported|unknown/i.test(e.message)) { blocking = false; log('BRPOP 안 됨 → 5초마다 확인으로 바꿈: ' + e.message); }
      else throw e;
    }
  }
  const r = await redis('RPOP', 'print:q');
  if (!r) await new Promise(r => setTimeout(r, 5000));
  return r ? JSON.parse(r) : null;
}
for (;;) {
  try {
    await beat();
    await syncKB();
    const job = await next();
    if (job) await handle(job, TOFILE);
    fails = 0;
  } catch (e) {
    fails++;
    if (fails === 1 || fails % 20 === 0) log('연결 오류(다시 시도): ' + e.message);
    await new Promise(r => setTimeout(r, Math.min(60000, 3000 * fails)));
  }
}
