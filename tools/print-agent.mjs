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
const { LABEL_CSS, labelPagesHTML, fitLabels } = globalThis.GaonLabel;
const LOGO = 'data:image/png;base64,' + fs.readFileSync(path.join(APP, 'logo.png')).toString('base64');
const EDGE = ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(f => fs.existsSync(f));
const EDGE_PROFILE = path.join(os.tmpdir(), 'gaon-print-edge'); // 평소 쓰는 Edge와 따로

function jobHTML(job) {
  const c = { name: job.customerName, label: job.label };
  const p = { ...job.product, lcode: job.product.code, lname: job.product.name, lmaterial: job.product.material };
  const opt = { qty: job.qty, date: job.date, count: job.count, small: job.size === '작게', big: job.size === '크게', wide: job.size === '가로형', tr: job.tr };
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>현품표</title><style>body{margin:0}${LABEL_CSS}</style></head><body>${labelPagesHTML(c, p, opt, LOGO)}<script>(${fitLabels.toString()})(document)</script></body></html>`;
}
const safe = v => String(v || '').replace(/[\\/:*?"<>|\s]+/g, ' ').trim().slice(0, 40);

async function makePdf(job) {
  const dir = path.join(OUT_ROOT, new Date().toISOString().slice(0, 7));
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${job.id}_${safe(job.label.title || job.customerName)}_${safe(job.product.code || job.product.name)}_${safe(job.qty)}_${job.tag || job.count + '장'}`);
  fs.writeFileSync(base + '.html', jobHTML(job));
  const pdf = base + '.pdf';
  fs.rmSync(pdf, { force: true });
  await run(EDGE, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', '--virtual-time-budget=5000', `--user-data-dir=${EDGE_PROFILE}`, `--print-to-pdf=${pdf}`, 'file:///' + (base + '.html').replace(/\\/g, '/')], { timeout: 60000 });
  for (let i = 0; i < 40 && !fs.existsSync(pdf); i++) await new Promise(r => setTimeout(r, 500));
  if (!fs.existsSync(pdf)) throw new Error('PDF를 만들지 못했어요');
  fs.rmSync(base + '.html', { force: true });
  return pdf;
}

async function printPdf(pdf, toFile, repeat = 1) {
  const ps = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'print-pdf.ps1'), '-Pdf', pdf, '-Repeat', String(Math.max(1, repeat | 0))];
  if (toFile) ps.push('-ToFile', pdf.replace(/\.pdf$/i, '_인쇄확인.pdf')); else ps.push('-Printer', PRINTER);
  const { stdout } = await run('powershell.exe', ps, { timeout: 120000 + repeat * 5000 });
  if (!/OK pages=/.test(stdout)) throw new Error('인쇄 오류: ' + stdout.trim().slice(0, 200));
  return stdout.trim();
}

// 상태 알리기
async function setStatus(job, status, msg = '') {
  const v = JSON.stringify({ id: job.id, status, msg, createdAt: job.createdAt, doneAt: Date.now() });
  if (LOCAL) return fetch(`${env.APP_URL || 'http://localhost:3000'}/api/print?a=done`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-agent-key': env.AGENT_KEY || '' }, body: JSON.stringify({ id: job.id, status, msg }) });
  await redis('SET', 'print:job:' + job.id, v, 'EX', 604800);
}

// A4 장 수(sheets)가 있으면 모든 장이 똑같으니 한 장만 PDF로 만들고 sheets 번 반복 (100장도 빠르게)
const PER_SHEET = { true: { 보통: 3, 작게: 5, 크게: 2, 가로형: 4 }, false: { 보통: 6, 작게: 10, 크게: 4, 가로형: 4 } };
async function sheetPdf(job) {
  const sheets = parseInt(job.sheets, 10) || 0;
  if (sheets < 1) return { pdf: await makePdf(job), repeat: 1 };
  const per = PER_SHEET[!!job.label.madeIn][job.size] || 6;
  return { pdf: await makePdf({ ...job, count: per, tag: `A4 ${sheets}장` }), repeat: sheets };
}

// ── 프린터 상태 보기 (용지 걸림·용지 없음·꺼짐 등 → 출력 건 사람 화면에 알림, 대표님 12/18) ──
const PROBLEM_KO = {
  PaperJam: '용지가 걸렸어요', PaperOut: '용지가 없어요', PaperProblem: '용지에 문제가 있어요', Offline: '프린터가 꺼져 있거나 연결이 끊겼어요',
  NotAvailable: '프린터 연결이 끊겼어요', DoorOpen: '프린터 덮개가 열려 있어요', NoToner: '토너가 없어요', OutputBinFull: '나온 종이 받침이 꽉 찼어요',
  UserIntervention: '프린터 화면을 확인해 주세요', ServerUnknown: '프린터 상태를 알 수 없어요', Error: '프린터에 오류가 났어요', Paused: '프린터가 일시 정지돼 있어요',
};
const WMI_ERR = { 4: '용지가 없어요', 6: '토너가 없어요', 7: '프린터 덮개가 열려 있어요', 8: '용지가 걸렸어요', 9: '프린터가 꺼져 있거나 연결이 끊겼어요', 10: '프린터 점검이 필요해요', 11: '나온 종이 받침이 꽉 찼어요' };
async function printerState() {
  const n = PRINTER.replace(/'/g, "''");
  const ps = `$ErrorActionPreference='SilentlyContinue'; $p=Get-Printer -Name '${n}'; $w=Get-CimInstance Win32_Printer -Filter "Name='${n.replace(/"/g, '')}'";` +
    `$j=@(Get-PrintJob -PrinterName '${n}' | ForEach-Object { @{doc=$_.DocumentName; st=[string]$_.JobStatus; done=$_.PagesPrinted; total=$_.TotalPages} });` +
    `[Console]::OutputEncoding=[Text.Encoding]::UTF8; @{status=[string]$p.PrinterStatus; offline=[bool]$w.WorkOffline; err=[int]$w.DetectedErrorState; jobs=$j} | ConvertTo-Json -Depth 4 -Compress`;
  try {
    const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 30000 });
    const r = JSON.parse(stdout.trim() || '{}');
    r.jobs = Array.isArray(r.jobs) ? r.jobs : r.jobs ? [r.jobs] : [];
    return r;
  } catch { return { status: '', jobs: [] }; }
}
function problemOf(st, myJob) {
  const out = new Set();
  for (const w of String(st.status || '').split(/[,\s]+/)) if (PROBLEM_KO[w]) out.add(PROBLEM_KO[w]);
  if (st.offline) out.add(PROBLEM_KO.Offline);
  if (WMI_ERR[st.err]) out.add(WMI_ERR[st.err]);
  if (myJob) {
    for (const w of ['PaperOut', 'Offline', 'UserIntervention', 'Paused', 'Blocked', 'Error']) if (myJob.st.includes(w)) out.add(PROBLEM_KO[w] || PROBLEM_KO.Error);
  }
  if (out.size > 1) out.delete(PROBLEM_KO.Error); // 자세한 말이 있으면 '오류'는 빼기
  return [...out].join(', ');
}
// 인쇄를 보낸 뒤 대기열에서 내 일이 빠질 때까지 지켜보기
async function watchPrint(job, docName, sheets) {
  const t0 = Date.now(), limit = 120e3 + sheets * 6e3;
  let told = '';
  for (;;) {
    await new Promise(r => setTimeout(r, 4000));
    await beat().catch(() => {}); // 오래 인쇄하는 동안에도 'PC 연결됨' 유지
    const st = await printerState();
    const mine = st.jobs.find(j => j.doc === docName);
    const prob = problemOf(st, mine);
    if (!mine) {
      // 대기열에서 빠진 뒤에도 잠깐 뒤 프린터 상태를 한 번 더 봄 (데이터를 다 받은 뒤 걸리는 경우)
      await new Promise(r => setTimeout(r, 8000));
      const p2 = problemOf(await printerState());
      if (p2) { await setStatus(job, 'trouble', p2); log(`문제 ${job.id}: ${p2}`); return false; }
      return true;
    }
    if (prob && prob !== told) { told = prob; await setStatus(job, 'trouble', prob); log(`문제 ${job.id}: ${prob}`); }
    else if (!prob && told) { told = ''; await setStatus(job, 'printing', '다시 인쇄 중'); }
    else if (!prob && mine.total) await setStatus(job, 'printing', `${mine.done || 0}/${mine.total}`);
    // 문제가 없는데 너무 오래 걸리면 알림, 문제가 계속되면 30분까지 지켜봄
    if (!prob && Date.now() - t0 > limit && told !== 'slow') { told = 'slow'; await setStatus(job, 'trouble', '프린터가 멈춘 것 같아요'); }
    if (Date.now() - t0 > 30 * 60e3) return false;
  }
}

async function handle(job, toFile = false) {
  log(`받음 ${job.id} | ${job.label.title} | ${job.product.code} ${job.product.name} | ${job.qty} | ${job.sheets ? 'A4 ' + job.sheets + '장 (' + job.count + '개)' : job.count + '장'} ${job.size}${job.who ? ' | ' + job.who : ''}`);
  try {
    await setStatus(job, 'printing');
    const { pdf, repeat } = await sheetPdf(job);
    const before = toFile ? '' : problemOf(await printerState());
    if (before) { await setStatus(job, 'trouble', before); log(`문제(보내기 전) ${job.id}: ${before}`); }
    const r = await printPdf(pdf, toFile, repeat);
    if (!toFile && !(await watchPrint(job, path.basename(pdf, '.pdf'), repeat))) { log(`인쇄 확인 못 함 ${job.id} → ${r}`); return; }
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
  const { pdf, repeat } = await sheetPdf(job);
  console.log(await printPdf(pdf, !args.includes('--paper'), repeat), pdf); // 시험은 기본으로 종이 없이 PDF만 (--paper 일 때만 프린터로)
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
  await redis('DEL', 'print:catalog'); // PM 수량이 제품목록에 바로 반영되게
  kbSig = sig;
  log(`PM 자료 올림: ${files.join(', ') || '없음'}`);
}

async function beat() {
  if (LOCAL || Date.now() - lastBeat < 30000) return;
  const problem = problemOf(await printerState());
  await redis('SET', 'print:agent', JSON.stringify({ at: Date.now(), printer: PRINTER, host: os.hostname(), problem }), 'EX', 120);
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
