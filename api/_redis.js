// 원격 현품표 출력 대기열: Upstash Redis(REST). Blob은 무료 한도(쓰기·목록 월 2,000회)가 작아 대기열로 쓰지 않음
// 환경변수가 없으면(로컬 확인) 메모리에 저장
const URL_ = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
export const hasRedis = !!(URL_ && TOKEN);

const mem = globalThis.__printMem || (globalThis.__printMem = new Map());
function memCmd([c, k, ...a]) {
  c = c.toUpperCase();
  const list = () => { if (!mem.has(k)) mem.set(k, []); return mem.get(k); };
  switch (c) {
    case 'GET': return mem.has(k) ? mem.get(k) : null;
    case 'SET': mem.set(k, a[0]); return 'OK';
    case 'DEL': return mem.delete(k) ? 1 : 0;
    case 'INCR': { const v = (parseInt(mem.get(k), 10) || 0) + 1; mem.set(k, String(v)); return v; }
    case 'INCRBY': { const v = (parseInt(mem.get(k), 10) || 0) + Number(a[0]); mem.set(k, String(v)); return v; }
    case 'EXPIRE': return 1;
    case 'LPUSH': list().unshift(...a.reverse()); return list().length;
    case 'RPOP': { const l = list(); return l.length ? l.pop() : null; }
    case 'LTRIM': { const l = list(); mem.set(k, l.slice(Number(a[0]), Number(a[1]) + 1)); return 'OK'; }
    case 'LRANGE': { const l = list(); const e = Number(a[1]); return l.slice(Number(a[0]), e < 0 ? l.length + e + 1 : e + 1); }
    default: throw new Error('지원 안 함: ' + c);
  }
}

export async function redis(...cmd) {
  cmd = cmd.map(String);
  if (!hasRedis) return memCmd(cmd);
  const r = await fetch(URL_, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(cmd) });
  const j = await r.json().catch(() => ({ error: 'Redis 응답 오류 ' + r.status }));
  if (j.error) throw new Error(j.error);
  return j.result;
}
