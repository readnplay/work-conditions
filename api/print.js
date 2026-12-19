// 원격 현품표 출력 (링크가 있으면 누구나): /print?k=<PRINT_KEY>
// GET  ?a=catalog            거래처·제품(현품표 칸만)
// GET  ?a=status[&id=]       PC 프린터 연결 상태 + 그 출력 요청 상태 + 최근 출력
// POST ?a=read  {image}      현품표 사진 → 칸 읽기 (Claude)
// POST ?a=job   {label,...}  출력 요청 → 대기열 → 공장 PC(tools/print-agent.mjs)가 꺼내 인쇄
// POST ?a=find  {text}      아는 만큼만 적은 글 → 제품목록·PM자료(print:kb)에서 찾아 칸 채우기 (Claude)
// POST ?a=tr    {values,langs} 현품표 값 → 영어·베트남어 (Claude, 30일 보관)
// 화면 언어: body.lang = 'ru' 이면 설명(why·notes)을 러시아어로 (러시아어 쓰는 직원용)
// 로컬 확인용: GET ?a=pull / POST ?a=done (x-agent-key) — 실제 PC 프로그램은 Redis를 직접 씀
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { noindex, getFile } from './_lib.js';
import { redis, hasRedis } from './_redis.js';

const MAX_SHEETS = 200;     // 한 번에 A4 최대 장 수 (대표님 12/18 "10장도 100장도")
const MAX_PER_DAY = 1000;  // 하루 A4 최대 장 수 (종이 낭비 막기)
// A4 한 장에 들어가는 현품표 수 (label.js 배치와 같게)
const perSheet = (size, made) => (made ? { 보통: 3, 작게: 5, 크게: 2, 가로형: 4 } : { 보통: 6, 작게: 10, 크게: 4, 가로형: 4 })[size] || 6;
const SIZES = ['보통', '작게', '크게', '가로형'];
const s = (v, n = 120) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 날짜

function keyOk(req) {
  const k = process.env.PRINT_KEY;
  if (!k) return !process.env.VERCEL; // 배포에서 키가 없으면 잠금
  const given = String(req.query.k || req.headers['x-print-key'] || '');
  return given.length === k.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(k));
}
function agentOk(req) {
  const k = process.env.AGENT_KEY;
  if (!k) return !process.env.VERCEL;
  const given = String(req.headers['x-agent-key'] || '');
  return given.length === k.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(k));
}

// 출력 화면에서 뺄 거래처(단종). Redis print:hidden 으로 바꿀 수 있음
const HIDDEN_DEFAULT = ['불루시아', '동양유니텍']; // 대표님 2026-12-18 "단종"
async function hiddenList() {
  const h = hasRedis ? await redis('GET', 'print:hidden') : null;
  return h ? JSON.parse(h) : HIDDEN_DEFAULT;
}

// 앱 제품목록에서 현품표에 찍는 칸만 (메모·단가·거래처 연락처는 내보내지 않음)
const normCode = v => String(v || '').replace(/[*`\s]/g, '').toUpperCase();
// PM자료 표에서 {거래처: {품번: '1,040 EA'}} 뽑기. 머리줄에 품번 칸과 '박스당' 칸이 있는 표만 (포대·발주 수량 표는 뺌)
function parsePacks(files) {
  const out = {};
  for (const [name, text] of Object.entries(files || {})) {
    const lines = String(text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].startsWith('|')) continue;
      const head = lines[i].split('|').slice(1, -1).map(x => x.trim());
      const ci = head.findIndex(h => /^(품번|CODE|품목번호)/i.test(h));
      const pi = head.findIndex(h => /박스당/.test(h) && !/포대|소포장/.test(h));
      if (ci < 0 || pi < 0) continue;
      for (let j = i + 1; j < lines.length && lines[j].startsWith('|'); j++) {
        const cells = lines[j].split('|').slice(1, -1).map(x => x.trim());
        if (/^:?-+:?$/.test(cells[0] || '')) continue;
        const code = normCode(cells[ci]), cell = String(cells[pi] || '').replace(/\*/g, '').trim();
        const m = /^([\d,]+)\s*(EA|개)?/i.exec(cell);
        if (!code || !m) continue;
        const n = parseInt(m[1].replace(/,/g, ''), 10);
        if (n > 0) (out[name] ||= {})[code] = n.toLocaleString('en-US') + ' EA';
      }
    }
  }
  return out;
}
async function pmPacks() {
  try { return parsePacks(JSON.parse((hasRedis ? await redis('GET', 'print:kb') : null) || '{}').files); } catch { return {}; }
}

async function catalog() {
  const cached = hasRedis ? await redis('GET', 'print:catalog') : null;
  if (cached) return JSON.parse(cached);
  const hidden = await hiddenList();
  const got = await getFile('catalog/catalog.json');
  const cat = got ? JSON.parse(got.buffer.toString('utf8')) : { customers: [] };
  const out = {
    customers: (cat.customers || []).map(c => ({
      name: c.name,
      label: { title: c.label?.title || '', extra: c.label?.extra || '', extraValue: c.label?.extraValue || '', codeLabel: c.label?.codeLabel || '', madeIn: !!c.label?.madeIn, hide: c.label?.hide || [], showDate: !!c.label?.showDate },
      products: (c.products || []).map(p => {
        const o = {};
        for (const k of ['code', 'name', 'spec', 'material', 'grade', 'color', 'pack', 'ul', 'model', 'lcode', 'lname', 'lmaterial']) if (typeof p[k] === 'string') o[k] = p[k];
        return o;
      }),
    })).filter(c => c.products.length && !hidden.includes(c.name)),
    updatedAt: cat.updatedAt || '',
  };
  // PM 자료의 '박스당 수량'을 현품표 수량으로 채움 (대표님 12/19 "수량 알고 있는건 그냥 넣어주세요"). PM 값이 더 새것이라 앞섬
  const packs = await pmPacks();
  for (const c of out.customers) {
    const m = packs[c.name]; if (!m) continue;
    for (const p of c.products) { const q = m[normCode(p.lcode || p.code)] || m[normCode(p.code)]; if (q) p.pack = q; }
  }
  if (hasRedis) await redis('SET', 'print:catalog', JSON.stringify(out), 'EX', 1800); // 30분 보관 → Blob 읽기 최소
  return out;
}

const READ_SYSTEM = `당신은 공장 박스에 붙은 '현품표'(제품 라벨) 사진을 읽어, 똑같은 현품표를 다시 인쇄할 수 있게 칸을 옮겨 적는 도우미입니다.
현품표는 보통 표 모양이고 왼쪽에 칸 이름, 오른쪽에 값이 있습니다: 업체명, (UL Number 또는 MODEL), 품목번호(또는 CODE, 품번), 품명, 규격, 원료, GRADE, 색상, 수량, 생산일자.
규칙
- 사진에 보이는 글자 그대로 적습니다. 대소문자·하이픈·띄어쓰기·괄호·㈜ 표기를 바꾸지 않습니다. 추측 금지. 안 보이거나 흐리면 빈칸("").
- 손글씨로 고친 값이 있으면 손글씨 값을 적고 notes 에 "손글씨" 라고 남깁니다.
- 수량은 숫자와 단위를 그대로(예: "1,500 EA", "312EA").
- 옆에 "MADE IN KOREA" 칸이 따로 있으면 made_in_korea=true.
- 현품표가 아닌 사진이면 is_label=false.
- 사진에 현품표가 여러 장이면 가장 또렷한 한 장만.`;

const READ_TOOL = {
  name: 'label_fields',
  description: '현품표 사진에서 읽은 칸',
  input_schema: {
    type: 'object',
    properties: {
      is_label: { type: 'boolean' },
      title: { type: 'string', description: '업체명 칸 값' },
      extra_label: { type: 'string', enum: ['', 'UL Number', 'MODEL'], description: 'UL Number 나 MODEL 칸이 있으면 그 이름' },
      extra_value: { type: 'string' },
      code_label: { type: 'string', description: '품목번호 칸의 이름 그대로(품목번호, CODE, 품번 등)' },
      code: { type: 'string' }, name: { type: 'string' }, spec: { type: 'string' }, material: { type: 'string' },
      grade: { type: 'string' }, color: { type: 'string' }, qty: { type: 'string' }, date: { type: 'string', description: '생산일자 칸 값(없으면 "")' },
      made_in_korea: { type: 'boolean' },
      other_rows: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: '위에 없는 칸 [이름, 값]' },
      notes: { type: 'string', description: '흐림·손글씨·잘림 등 확인할 점(한국어, 짧게)' },
    },
    required: ['is_label', 'title', 'code', 'name', 'qty'],
  },
};

async function readPhoto(dataUrl, lang) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('사진 형식이 맞지 않습니다');
  if (m[2].length > 6_000_000) throw new Error('사진이 너무 큽니다');
  const client = new Anthropic();
  const r = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 1500,
    system: READ_SYSTEM + (lang === 'ru' ? '\n- 사용자는 러시아어를 씁니다. notes 는 러시아어로 씁니다.' : ''),
    tools: [READ_TOOL],
    tool_choice: { type: 'tool', name: 'label_fields' },
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } },
      { type: 'text', text: '이 현품표의 칸을 읽어 주세요.' },
    ] }],
  });
  const t = r.content.find(b => b.type === 'tool_use');
  if (!t) throw new Error('읽지 못했습니다');
  return t.input;
}

// ── 아는 만큼만 적으면 찾아 주기 ──
const FIND_SYSTEM = `당신은 가온텍(사출 부품 제조) 현품표 담당 도우미입니다. 현장 사람이 아는 만큼만 적은 글(거래처, 품번 일부, 품명 일부, 별칭, 수량 등)을 보고
아래 [제품목록]과 [PM 자료]에서 해당 제품을 찾아 현품표 칸을 채웁니다.
규칙
- 근거가 있는 값만 씁니다. 없는 값은 "" 로 둡니다. 지어내지 않습니다.
- [PM 자료]의 "꼭 지킬 점"(올바른 품번·철자·업체명)은 [제품목록]보다 우선합니다. 값이 다르면 PM 자료 값을 쓰고 notes 에 짧게 알립니다.
- [제품목록]에 있는 제품이면 source="catalog", customer 와 code 를 목록의 거래처·품번과 정확히 같게 적습니다. 목록에 없고 PM 자료에만 있으면 source="pm".
- 후보가 여럿이면 가능성 높은 순으로 최대 5개. 확실하지 않으면 confidence 를 낮게.
- 글에 수량(예: 500개, 1,180EA)이 있으면 qty 에 "1,180 EA" 꼴로. 현품표 장 수(예: 6장)가 글에 있을 때만 count 에 숫자로, 없으면 count 를 넣지 않습니다. '6장'의 6은 품번(6번)이 아닙니다.
- 단종 거래처(불루시아, 동양유니텍)는 찾지 않습니다.`;
const FIND_TOOL = {
  name: 'found', description: '찾은 제품 후보',
  input_schema: { type: 'object', properties: {
    matches: { type: 'array', items: { type: 'object', properties: {
      source: { type: 'string', enum: ['catalog', 'pm'] }, customer: { type: 'string' }, title: { type: 'string', description: '현품표 업체명 칸' },
      code: { type: 'string' }, name: { type: 'string' }, spec: { type: 'string' }, material: { type: 'string' }, grade: { type: 'string' }, color: { type: 'string' },
      pack: { type: 'string', description: '박스당 수량' }, confidence: { type: 'string', enum: ['높음', '보통', '낮음'] }, why: { type: 'string', description: '찾은 근거(짧게)' },
    }, required: ['source', 'customer', 'code', 'name', 'confidence', 'why'] } },
    qty: { type: 'string' }, count: { type: 'integer' }, notes: { type: 'string' },
  }, required: ['matches'] },
};
async function findProduct(text, lang) {
  text = s(text, 300);
  if (!text) throw new Error('아는 내용을 적어 주세요');
  const cat = await catalog();
  const lines = [];
  for (const c of cat.customers) for (const p of c.products) lines.push([c.name, c.label.title, p.code, p.lcode, p.name, p.lname, p.spec, p.material, p.grade, p.color, p.pack].map(v => v || '').join(' | '));
  const kb = hasRedis ? JSON.parse((await redis('GET', 'print:kb')) || '{"files":{}}') : { files: {} };
  const pm = Object.entries(kb.files || {}).map(([f, t]) => `### ${f}\n${t}`).join('\n\n').slice(0, 60000);
  const client = new Anthropic();
  const r = await client.messages.create({
    model: 'claude-haiku-5-5', max_tokens: 2000, system: FIND_SYSTEM + (lang === 'ru' ? RU_NOTE + ' 현장 글이 러시아어일 수 있습니다.' : ''), tools: [FIND_TOOL], tool_choice: { type: 'tool', name: 'found' },
    messages: [{ role: 'user', content: `[제품목록] (거래처 | 현품표업체명 | 품번 | 현품표품번 | 품명 | 현품표품명 | 규격 | 원료 | GRADE | 색상 | 박스당수량)\n${lines.join('\n')}\n\n[PM 자료]\n${pm || '(없음)'}\n\n[현장에서 적은 글]\n${text}` }],
  });
  const t = r.content.find(b => b.type === 'tool_use');
  return t ? t.input : { matches: [] };
}

// ── 현품표에 함께 넣는 말 (영어·베트남어) ──
const TR_FIELDS = ['title', 'name', 'spec', 'material', 'grade', 'color', 'qty', 'date'];
const TR_LANGS = { en: '영어(English)', vi: '베트남어(Tiếng Việt)' };
async function translateTo(lang, values) {
  const v = {}; for (const k of TR_FIELDS) v[k] = s(values?.[k], 200);
  const key = `print:tr:${lang}:` + crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');
  const hit = hasRedis ? await redis('GET', key) : null;
  if (hit) return JSON.parse(hit);
  const client = new Anthropic();
  const r = await client.messages.create({
    model: 'claude-haiku-5-5', max_tokens: 800,
    system: `공장 박스 현품표(제품 라벨)의 값을 ${TR_LANGS[lang]}로 옮깁니다. 품번·모델·숫자·규격 기호(Ø, ×, *, mm)·원료 상표(LG, LUPOY, SABIC 등)·영문 약어는 그대로 둡니다. 한국어 낱말과 색상 이름만 짧은 라벨 표현으로 바꿉니다. 한국 회사 이름은 영문 표기가 알려져 있으면 그것, 아니면 로마자로((주)·㈜는 Co., Ltd. 로). 수량 단위 EA 는 영어는 EA 그대로, 베트남어는 "cái". 이미 그 언어로 맞는 값은 그대로. 빈칸은 빈칸.`,
    tools: [{ name: 'tr', description: '옮긴 값', input_schema: { type: 'object', properties: Object.fromEntries(TR_FIELDS.map(k => [k, { type: 'string' }])), required: TR_FIELDS } }],
    tool_choice: { type: 'tool', name: 'tr' },
    messages: [{ role: 'user', content: JSON.stringify(v) }],
  });
  const out = r.content.find(b => b.type === 'tool_use')?.input || {};
  const res = {}; for (const k of TR_FIELDS) res[k] = s(out[k], 200);
  if (hasRedis) await redis('SET', key, JSON.stringify(res), 'EX', 2592000);
  return res;
}
async function translateAll(values, langs) {
  const out = {};
  for (const l of (Array.isArray(langs) ? langs : []).filter(l => TR_LANGS[l])) out[l] = await translateTo(l, values);
  return out;
}
const RU_NOTE = '\n- 이번 사용자는 러시아어를 씁니다. why 와 notes 는 러시아어로 씁니다. (현품표 칸 값은 그대로)';

// 출력 요청 정리: 화면에서 고친 값 그대로 인쇄
function cleanJob(b) {
  const L = b.label || {};
  const job = {
    customerName: s(b.customerName, 60),
    label: {
      title: s(L.title, 80), extra: ['UL Number', 'MODEL'].includes(L.extra) ? L.extra : '', extraValue: s(L.extraValue, 80),
      codeLabel: s(L.codeLabel, 20) || '품목번호', madeIn: !!L.madeIn, showDate: !!L.showDate,
      hide: (Array.isArray(L.hide) ? L.hide : []).filter(h => ['규격', '원료', 'GRADE', '색상', '생산일자'].includes(h)),
    },
    product: {},
    qty: s(b.qty, 40), date: s(b.date, 20),
    size: SIZES.includes(b.size) ? b.size : '보통',
    sheets: 1, count: 1,
    who: s(b.who, 30),
  };
  // A4 장 수: sheets 가 오면 그대로, 예전 화면(count 만)이면 올림
  const per = perSheet(job.size, job.label.madeIn);
  job.sheets = Math.max(1, Math.min(MAX_SHEETS, parseInt(b.sheets, 10) || Math.ceil((parseInt(b.count, 10) || per) / per)));
  job.count = job.sheets * per;
  // 영어·베트남어 함께는 씨프로만 (대표님 2026-12-18 "씨프로만, 나머지 업체는 필요 없음")
  const isCpro = job.customerName === '씨프로' || /^CPRO$/i.test(job.label.title);
  const langs = isCpro ? (Array.isArray(b.tr?.langs) ? b.tr.langs : []).filter(l => TR_LANGS[l]) : [];
  if (langs.length) { job.tr = { langs, values: {} }; for (const l of langs) { job.tr.values[l] = {}; for (const k of TR_FIELDS) job.tr.values[l][k] = s(b.tr.values?.[l]?.[k], 200); } }
  for (const k of ['code', 'name', 'spec', 'material', 'grade', 'color']) job.product[k] = s(b.product?.[k], 200);
  if (!job.label.title && !job.product.name) throw new Error('업체명이나 품명을 넣어 주세요');
  return job;
}

export default async function handler(req, res) {
  noindex(res);
  const a = req.query.a;
  try {
    // ── 로컬 확인용 PC 쪽 ──
    if (a === 'pull' || a === 'done') {
      if (!agentOk(req)) return res.status(401).json({ error: 'agent key' });
      if (a === 'pull') {
        await redis('SET', 'print:agent', JSON.stringify({ at: Date.now(), printer: s(req.query.printer, 60) }), 'EX', 120);
        const j = await redis('RPOP', 'print:q');
        return res.json({ job: j ? JSON.parse(j) : null });
      }
      const { id, status, msg } = req.body || {};
      const cur = JSON.parse((await redis('GET', 'print:job:' + s(id, 40))) || '{}');
      await redis('SET', 'print:job:' + s(id, 40), JSON.stringify({ ...cur, status: s(status, 20), msg: s(msg, 300), doneAt: Date.now() }), 'EX', 604800);
      return res.json({ ok: true });
    }

    if (!keyOk(req)) return res.status(401).json({ error: '링크가 맞지 않습니다. 받은 링크를 그대로 열어 주세요.' });
    if (process.env.VERCEL && !hasRedis && a === 'job') return res.status(503).json({ error: '출력 대기열(Upstash)이 아직 연결되지 않았어요. 담당자에게 알려 주세요.' });

    if (req.method === 'GET' && a === 'catalog') return res.json(await catalog());

    if (req.method === 'GET' && a === 'status') {
      const ag = JSON.parse((await redis('GET', 'print:agent')) || 'null');
      const job = req.query.id ? JSON.parse((await redis('GET', 'print:job:' + s(req.query.id, 40))) || 'null') : null;
      const recent = req.query.recent ? (await redis('LRANGE', 'print:recent', 0, 19)).map(x => JSON.parse(x)) : undefined;
      const online = !!ag && Date.now() - ag.at < 90e3;
      return res.json({ online, printer: ag?.printer || '', problem: online ? ag?.problem || '' : '', lastSeen: ag?.at || 0, job, recent, usedToday: Number(await redis('GET', 'print:sheets:' + today())) || 0, maxPerDay: MAX_PER_DAY });
    }

    if (req.method === 'POST' && a === 'read') return res.json({ fields: await readPhoto(req.body?.image, req.body?.lang) });
    if (req.method === 'POST' && a === 'find') return res.json(await findProduct(req.body?.text, req.body?.lang));
    if (req.method === 'POST' && a === 'tr') return res.json({ values: await translateAll(req.body?.values, req.body?.langs) });

    if (req.method === 'POST' && a === 'job') {
      const job = cleanJob(req.body || {});
      const used = await redis('INCRBY', 'print:sheets:' + today(), job.sheets);
      if (used === job.sheets) await redis('EXPIRE', 'print:sheets:' + today(), 172800);
      if (used > MAX_PER_DAY) {
        await redis('INCRBY', 'print:sheets:' + today(), -job.sheets);
        return res.status(429).json({ error: `오늘 출력 한도(${MAX_PER_DAY}장)를 넘었습니다. 대표님께 말씀해 주세요.` });
      }
      job.id = new Date(Date.now() + 9 * 3600e3).toISOString().slice(2, 19).replace(/[-T:]/g, '') + '-' + crypto.randomBytes(3).toString('hex');
      job.createdAt = Date.now();
      await redis('SET', 'print:job:' + job.id, JSON.stringify({ id: job.id, status: 'queued', createdAt: job.createdAt }), 'EX', 604800);
      await redis('LPUSH', 'print:q', JSON.stringify(job));
      await redis('LPUSH', 'print:recent', JSON.stringify(job));
      await redis('LTRIM', 'print:recent', 0, 49);
      return res.json({ id: job.id });
    }
    res.status(405).json({ error: 'method' });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
}
