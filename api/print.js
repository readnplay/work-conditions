// 원격 현품표 출력 (링크가 있으면 누구나): /print?k=<PRINT_KEY>
// GET  ?a=catalog            거래처·제품(현품표 칸만)
// GET  ?a=status[&id=]       PC 프린터 연결 상태 + 그 출력 요청 상태 + 최근 출력
// POST ?a=read  {image}      현품표 사진 → 칸 읽기 (Claude)
// POST ?a=job   {label,...}  출력 요청 → 대기열 → 공장 PC(tools/print-agent.mjs)가 꺼내 인쇄
// 로컬 확인용: GET ?a=pull / POST ?a=done (x-agent-key) — 실제 PC 프로그램은 Redis를 직접 씀
import crypto from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { noindex, getFile } from './_lib.js';
import { redis, hasRedis } from './_redis.js';

const MAX_PER_JOB = 60;    // 한 번에 최대 장 수
const MAX_PER_DAY = 600;   // 하루 최대 장 수 (종이 낭비 막기)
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

// 앱 제품목록에서 현품표에 찍는 칸만 (메모·단가·거래처 연락처는 내보내지 않음)
async function catalog() {
  const cached = hasRedis ? await redis('GET', 'print:catalog') : null;
  if (cached) return JSON.parse(cached);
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
    })).filter(c => c.products.length),
    updatedAt: cat.updatedAt || '',
  };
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

async function readPhoto(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new Error('사진 형식이 맞지 않습니다');
  if (m[2].length > 6_000_000) throw new Error('사진이 너무 큽니다');
  const client = new Anthropic();
  const r = await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 1500,
    system: READ_SYSTEM,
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
    count: Math.max(1, Math.min(MAX_PER_JOB, parseInt(b.count, 10) || 6)),
    who: s(b.who, 30),
  };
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
    if (process.env.VERCEL && !hasRedis && a !== 'catalog') return res.status(503).json({ error: '출력 대기열(Upstash)이 아직 연결되지 않았어요. 담당자에게 알려 주세요.' });

    if (req.method === 'GET' && a === 'catalog') return res.json(await catalog());

    if (req.method === 'GET' && a === 'status') {
      const ag = JSON.parse((await redis('GET', 'print:agent')) || 'null');
      const job = req.query.id ? JSON.parse((await redis('GET', 'print:job:' + s(req.query.id, 40))) || 'null') : null;
      const recent = req.query.recent ? (await redis('LRANGE', 'print:recent', 0, 19)).map(x => JSON.parse(x)) : undefined;
      const online = !!ag && Date.now() - ag.at < 90e3;
      return res.json({ online, printer: ag?.printer || '', lastSeen: ag?.at || 0, job, recent, usedToday: Number(await redis('GET', 'print:day:' + today())) || 0, maxPerDay: MAX_PER_DAY });
    }

    if (req.method === 'POST' && a === 'read') return res.json({ fields: await readPhoto(req.body?.image) });

    if (req.method === 'POST' && a === 'job') {
      const job = cleanJob(req.body || {});
      const used = await redis('INCRBY', 'print:day:' + today(), job.count);
      if (used === job.count) await redis('EXPIRE', 'print:day:' + today(), 172800);
      if (used > MAX_PER_DAY) {
        await redis('INCRBY', 'print:day:' + today(), -job.count);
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
