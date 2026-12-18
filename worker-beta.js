// =====================================================
// RainbowKidz API - Cloudflare Worker
// =====================================================
// Worker 이름 : rainbowkidz-api-beta
// 배포 URL    : https://rainbowkidz-api-beta.irunaru.workers.dev
// 배포 명령   : wrangler deploy --config wrangler-beta.toml
//
// 필요한 Secret (wrangler secret put 으로 설정):\n//   SUPABASE_URL             - Supabase 프로젝트 URL\n//   SUPABASE_SERVICE_ROLE_KEY - Supabase service_role 키\n//   ADMIN_KEY                - 관리자 키 (X-Admin-Key fallback용, 마이그레이션 후 제거 가능)\n//   ADMIN_PW                 - 관리자 비밀번호 (서버에만 존재)\n//   ADMIN_TOKEN_SECRET       - HMAC 토큰 서명용 랜덤 시크릿 (32자 이상 권장)\n//   GEMINI_API_KEY           - Google Gemini API 키\n// =====================================================

// ── 모듈 스코프 (Worker 재사용 시 캐시가 살아있음) ──
const RATE_LIMITS = new Map();      // IP/게스트별 요청 제한 Map
let BOARD_CACHE = null;             // 게시판 ID 캐시 (slug → id)
let BOARD_CACHE_TIME = 0;           // 캐시 생성 시각
const BOARD_CACHE_TTL = 3600_000;  // 캐시 유효 시간: 1시간(ms)
let BANNED_WORDS_CACHE = null;      // 금지어 캐시
let BANNED_WORDS_CACHE_TIME = 0;   // 금지어 캐시 생성 시각

// 허용된 CORS 출처 목록
const ALLOWED_ORIGINS = [
  'https://rainbow.irunaru.com',
  'http://localhost:3000',
  'http://localhost:8080',
];

// ── 자동 캐릭터 댓글 예약 (새 글/새 댓글 모두 사용)
async function autoScheduleComments(postId, postInfoHint, env, supabase, geminiGenerate) {
  try {
    const [postInfoRes, charsRes] = await Promise.all([
      supabase(`/rest/v1/posts?select=id,title,body,system_user_id&id=eq.${postId}&limit=1`),
      supabase('/rest/v1/system_users?select=id,display_name,emoji,mbti,speech_style,personality,response_speed&order=id.asc'),
    ]);
    if (!postInfoRes.ok) { console.error('[autoScheduleComments] 글 정보 조회 실패:', await postInfoRes.text()); return; }
    if (!charsRes.ok)    { console.error('[autoScheduleComments] 캐릭터 조회 실패:', await charsRes.text()); return; }
    const postInfo = (await postInfoRes.json())[0] || postInfoHint;
    const allChars = await charsRes.json();
    if (!allChars.length) return;

    // 5명 랜덤 선정 (글 작성자 캐릭터 제외)
    const selected = allChars
      .filter(c => c.id !== postInfo?.system_user_id)
      .sort(() => Math.random() - 0.5)
      .slice(0, 5);

    // 기존 댓글 맥락
    const cmtCtxRes = await supabase(
      `/rest/v1/comments?select=body,nickname&post_id=eq.${postId}&deleted_at=is.null&order=created_at.desc&limit=5`
    );
    const existingCmts = cmtCtxRes.ok ? (await cmtCtxRes.json()).reverse() : [];
    const cmtCtx = existingCmts.length
      ? `\n\n[기존 댓글]\n${existingCmts.map(cm => `- ${cm.nickname||'누군가'}: ${cm.body}`).join('\n')}`
      : '';

    const now = Date.now();
    await Promise.all(selected.map(async (ch, i) => {
      const speed    = ch.response_speed || 30; // 분 단위
      // i번째 캐릭터: speed*(i+0.5) 분 기준, ±25% 랜덤 jitter
      const baseMin  = speed * (i + 0.5);
      const jitter   = (Math.random() - 0.5) * speed * 0.5;
      const delayMs  = Math.max((baseMin + jitter) * 60 * 1000, 60_000); // 최소 1분
      const scheduledAt = new Date(now + delayMs).toISOString();

      // 이 캐릭터의 과거 댓글 3~5개 조회 (말투 참고용)
      const pastRes = await supabase(
        `/rest/v1/comments?select=body&system_user_id=eq.${ch.id}&deleted_at=is.null&order=created_at.desc&limit=5`
      );
      const pastCmts = pastRes.ok ? await pastRes.json() : [];
      const pastCtx = pastCmts.length
        ? `\n\n[${ch.display_name}의 최근 댓글 예시]\n${pastCmts.map(c => '- ' + c.body).join('\n')}`
        : '';

      // 캐릭터 personality 기반 역할 판별
      const personality = (ch.personality || '').toLowerCase();
      let roleGuide = '';
      if (personality.includes('질문') || personality.includes('호기심')) {
        roleGuide = '- 글의 내용에 대해 "왜?", "어떻게?" 같은 호기심 어린 질문을 1개 포함해서 댓글을 써줘.';
      } else if (personality.includes('반론') || personality.includes('다른')) {
        roleGuide = '- 글의 내용에 살짝 다른 시각이나 반론을 제시하는 댓글을 써줘. 싸우는 게 아니라 "근데 나는 좀 다르게 생각해" 느낌으로.';
      } else if (personality.includes('공감') || personality.includes('경험')) {
        roleGuide = '- 글의 내용에 공감하면서 나의 비슷한 경험을 한 문장 덧붙이는 댓글을 써줘.';
      } else {
        roleGuide = '- 글의 내용에 자연스럽게 반응하되, 마지막에 짧은 질문을 하나 덧붙여줘.';
      }

      const prompt = `너는 ${ch.display_name}(${ch.mbti||''})야.
말투: ${ch.speech_style||''}${pastCtx}

아래 게시글에 이 캐릭터 말투로 댓글을 써줘.
글 제목: ${postInfo?.title||''}
글 내용: ${(postInfo?.body||'').slice(0,150)}${cmtCtx}

${roleGuide}
- 1~2문장, 20자 이상, 이 캐릭터답게
- JSON만 출력 (설명/마크다운/백틱 절대 금지)
{"comment":"댓글내용"}`;

      try {
        const parsed = await geminiGenerate(prompt, 500);
        const commentBody = parsed.comment || '';
        if (!commentBody) return;

        await supabase('/rest/v1/comments', {
          method: 'POST',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({
            post_id: Number(postId), author_type: 'system',
            system_user_id: ch.id, nickname: ch.display_name,
            body: commentBody, scheduled_at: scheduledAt,
          }),
        });
      } catch(e) {
        console.error('[autoScheduleComments] charId=' + ch.id + ' error:', e?.message || e);
      }
    }));

    // 자동 야르~ : 댓글 예약된 캐릭터 중 일부(약 70%)가 좋아요를 누름
    const yarChars = selected.filter(() => Math.random() < 0.7);
    if (yarChars.length) {
      await supabase('/rest/v1/post_likes', {
        method: 'POST',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(yarChars.map(ch => ({
          post_id: Number(postId), guest_id: null, nickname: ch.display_name,
        }))),
      });
    }

    // 캐릭터들이 글을 읽은 만큼 조회수 반영 (참여 캐릭터 수 + 1~3 랜덤)
    const viewAdd = selected.length + 1 + Math.floor(Math.random() * 3);
    const vRes = await supabase(`/rest/v1/posts?select=view_count&id=eq.${postId}&limit=1`);
    if (vRes.ok) {
      const vRows = await vRes.json();
      if (vRows.length) {
        await supabase(`/rest/v1/posts?id=eq.${postId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ view_count: (vRows[0].view_count || 0) + viewAdd }),
        });
      }
    }
  } catch(e) {
    console.error('[autoScheduleComments] fatal:', e?.message || e);
  }
}


// ── 자동 글쓰기 (Cron Trigger) ──────────────────────────────
async function autoPostDaily(env, supabase, geminiGenerate) {
  // KST 기준 오늘 날짜 (UTC+9)
  const nowKST   = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const todayKST = nowKST.toISOString().slice(0, 10);
  const hourKST  = nowKST.getUTCHours();
  console.log(`[autoPost] KST ${hourKST}시, 날짜: ${todayKST}`);

  // 오늘 system 글 몇 건인지 확인
  const countRes = await supabase(
    `/rest/v1/posts?select=id&author_type=eq.system&deleted_at=is.null` +
    `&created_at=gte.${todayKST}T00:00:00%2B09:00&created_at=lte.${todayKST}T23:59:59%2B09:00`
  );
  if (!countRes.ok) { console.log('[autoPost] countRes 실패'); return; }
  const todayPosts = await countRes.json();
  const todayCount = todayPosts.length;
  console.log(`[autoPost] 오늘 게시 수: ${todayCount}`);

  // 하루 3건 목표
  const remaining = 3 - todayCount;
  if (remaining <= 0) { console.log('[autoPost] 오늘 목표 달성, skip'); return; }

  // 활성 시간대: KST 9시~21시에만 게시
  if (hourKST < 9 || hourKST >= 21) { console.log(`[autoPost] 활성 시간 외(${hourKST}시), skip`); return; }
  const activeHoursLeft = Math.max(21 - hourKST, 1);
  const prob = Math.min(remaining / activeHoursLeft, 1);
  const rand = Math.random();
  console.log(`[autoPost] prob: ${prob.toFixed(2)}, rand: ${rand.toFixed(2)}`);
  if (rand > prob) { console.log('[autoPost] 확률 miss, skip'); return; }

  // 전체 캐릭터 조회 (personality 포함)
  const charsRes = await supabase(
    `/rest/v1/system_users?select=id,display_name,emoji,animal_type,mbti,speech_style,personality,group_type&order=id.asc`
  );
  if (!charsRes.ok) { console.error('[autoPostDaily] 캐릭터 조회 실패:', await charsRes.text()); return; }
  const chars = await charsRes.json();
  if (!chars.length) return;

  // 최근 3일 내 글 쓴 캐릭터 ID 조회
  const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const recentRes = await supabase(
    `/rest/v1/posts?select=system_user_id&author_type=eq.system&deleted_at=is.null&created_at=gte.${threeDaysAgo}`
  );
  const recentIds = new Set(
    recentRes.ok ? (await recentRes.json()).map(p => p.system_user_id).filter(Boolean) : []
  );

  // 최근 글 쓴 캐릭터 제외 후 랜덤 선정 (없으면 전체에서 랜덤)
  const candidates = chars.filter(c => !recentIds.has(c.id));
  const pool = candidates.length > 0 ? candidates : chars;
  const char = pool[Math.floor(Math.random() * pool.length)];
  console.log(`[autoPost] 선정 캐릭터: ${char.display_name} (후보 ${pool.length}명 중)`);

  // Gemini로 글 생성 (하브루타 방식: 경험 + 궁금증 + 열린 질문)
  const prompt = `너는 ${char.display_name}(${char.animal_type||''}, ${char.mbti||''})야.
말투: ${char.speech_style||''}
성격: ${char.personality||''}

유치원/어린이집 게시판에 올릴 글을 이 캐릭터 특유의 말투로 써줘.
글은 반드시 아래 구조를 따라야 해:
1. 오늘 겪은 일이나 느낀 것 (1~2문장)
2. 그것에 대한 궁금증이나 생각 (1문장)
3. 친구들에게 던지는 열린 질문으로 끝내기 (1문장, "너희는 어때?", "왜 그런 걸까?" 같은 형식)

- 전체 3~4문장, 50자 이상, 영어 단어 1개 자연스럽게 포함
- JSON만 출력 (설명/마크다운/백틱 절대 금지)
{"body":"본문"}`;

  try {
    const parsed = await geminiGenerate(prompt, 1500);
    const body   = parsed.body || parsed.본문 || Object.values(parsed).find(v => typeof v === 'string') || '';
    if (!body || body.length < 10) return;

// 🔥 추가: 게시판 ID 조회
    const boardRes = await supabase('/rest/v1/boards?select=id&slug=eq.classroom&limit=1');
    const boardId = boardRes.ok ? (await boardRes.json())[0]?.id : null;

    // 게시
    const postRes = await supabase('/rest/v1/posts', {
      method: 'POST',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({
        board_id: boardId, // 🔥 여기에 추가됨
        author_type: 'system',
        system_user_id: char.id,
        title: '',
        body,
        is_notice: false,
      }),
    });
    
    if (!postRes.ok) return;
    const saved = (await postRes.json())[0];
    if (!saved?.id) return;

    // 자동 댓글 트리거
    await autoScheduleComments(saved.id, saved, env, supabase, geminiGenerate);
  } catch(e) {
    console.error('[autoPostDaily] error:', e?.message || e);
  }
}

export default {
  // Cron Trigger
  async scheduled(event, env, ctx) {
    const supabase = async (p, opts = {}) => {
      const url = `${env.SUPABASE_URL}${p}`;
      const headers = {
        'Content-Type': 'application/json',
        'apikey': env.SUPABASE_SERVICE_ROLE_KEY,
        'Authorization': `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        ...(opts.headers || {}),
      };
      return fetch(url, { ...opts, headers });
    };
    const geminiGenerate = async (prompt, maxTokens = 512) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: '당신은 JSON만 출력하는 어시스턴트입니다. 어떤 경우에도 JSON 외의 텍스트, 설명, 마크다운을 출력하지 마세요.' }] },
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.9, maxOutputTokens: maxTokens },
        }),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`gemini_error: ${res.status} ${errText}`);
      }
      const data = await res.json();
      const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!raw) throw new Error(`gemini_empty: ${JSON.stringify(data).slice(0, 200)}`);
      const stripped = raw.replace(/```json|```/gi, '').trim();
      const jsonStart = stripped.indexOf('{');
      if (jsonStart === -1) throw new Error(`gemini_parse_error: ${stripped.slice(0, 200)}`);
      const jsonStr = stripped.slice(jsonStart);
      try { return JSON.parse(jsonStr); } catch {}
      const lb = jsonStr.lastIndexOf('}');
      if (lb > 0) { try { return JSON.parse(jsonStr.slice(0, lb + 1)); } catch {} }
      const ef = key => { const m = jsonStr.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)')); return m ? m[1] : ''; };
      const title = ef('title'), body = ef('body'), comment = ef('comment');
      if (title || body || comment) return { title, body, comment };
      throw new Error(`gemini_parse_error: ${jsonStr.slice(0, 200)}`);
    };
    ctx.waitUntil(autoPostDaily(env, supabase, geminiGenerate));
  },

  async fetch(request, env, ctx) {

    // ── CORS 헤더 설정 ──────────────────────────────
    const reqOrigin = request.headers.get('Origin') || '';
    const corsOrigin = ALLOWED_ORIGINS.includes(reqOrigin) ? reqOrigin : ALLOWED_ORIGINS[0];
    const CORS = {
      'Access-Control-Allow-Origin': corsOrigin,
      'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Admin-Key,Authorization',
      'Access-Control-Allow-Credentials': 'true', // 쿠키 전송 허용
      'Vary': 'Origin',
    };

    // OPTIONS preflight 즉시 응답
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS });
    }

    const url  = new URL(request.url);
    const path = url.pathname;

    // ── 공통 헬퍼 ───────────────────────────────────

    /** JSON 응답 생성. extraHeaders에 Set-Cookie 등 추가 헤더 전달 가능 */
    const json = (data, status = 200, extraHeaders = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
      });

    /** 에러 응답 */
    const bad = (error, status = 400) => json({ ok: false, error }, status);

    /** Supabase REST API 호출 (service_role 키 사용) */
    const supabase = async (p, opts = {}) => {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
        throw new Error('supabase_env_missing');
      const headers = new Headers(opts.headers || {});
      headers.set('apikey', env.SUPABASE_SERVICE_ROLE_KEY);
      headers.set('Authorization', `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      return fetch(env.SUPABASE_URL + p, { ...opts, headers });
    };

    /** 요청 body를 JSON으로 파싱 (실패 시 null) */
    const bodyJson = async () => {
      try { return await request.json(); } catch { return null; }
    };

    /** HTML 특수문자 이스케이프 */
    const sanitize = (text) =>
      String(text || '').replace(/<script[\s\S]*?<\/script>/gi, '').trim();

    /** 금지어 체크. 금지어 포함 시 해당 단어 반환, 없으면 null */
    const checkBannedWords = async (text) => {
      try {
        const now = Date.now();
        if (!BANNED_WORDS_CACHE || now - BANNED_WORDS_CACHE_TIME > 3600_000) {
          const res = await supabase('/rest/v1/banned_words?select=word');
          if (res.ok) {
            BANNED_WORDS_CACHE = await res.json();
            BANNED_WORDS_CACHE_TIME = now;
          }
        }
        if (!BANNED_WORDS_CACHE) return null;
        const lower = text.toLowerCase();
        for (const row of BANNED_WORDS_CACHE) {
          if (lower.includes(row.word.toLowerCase())) return row.word;
        }
      } catch {}
      return null;
    };

    /** 닉네임 유효성 검사. 문제 있으면 에러문자열, 없으면 null */
    const validateNick = (nick) => {
      if (typeof nick !== 'string') return 'nickname_must_be_string';
      const t = nick.trim();
      if (t.length < 1 || t.length > 10) return 'nickname_length_1_10';
      if (!/^[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ]+$/.test(t)) return 'nickname_invalid_chars';
      const blocked = ['관리자','admin','운영자','선생님','teacher','system'];
      if (blocked.some(w => t.toLowerCase().includes(w.toLowerCase()))) return 'nickname_forbidden';
      return null;
    };

    /** 요청 제한 체크. 초과 시 false */
    const rateCheck = (key, max, windowMs) => {
      const now = Date.now();
      // Map이 너무 커지면 만료된 항목 정리
      if (RATE_LIMITS.size > 10000) {
        for (const [k, v] of RATE_LIMITS) { if (now > v.resetAt) RATE_LIMITS.delete(k); }
      }
      const rec = RATE_LIMITS.get(key);
      if (!rec || now > rec.resetAt) { RATE_LIMITS.set(key, { count: 1, resetAt: now + windowMs }); return true; }
      if (rec.count >= max) return false;
      rec.count++;
      return true;
    };

    const clientIP = () => request.headers.get('cf-connecting-ip') || 'unknown';

    /** Cookie 파싱 */
    const parseCookies = () => {
      const out = {};
      const raw = request.headers.get('Cookie') || '';
      raw.split(';').forEach(p => {
        const i = p.indexOf('=');
        if (i !== -1) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
      });
      return out;
    };

    const getGuestId = (fallback = null) => {
      const c = parseCookies()['bbs_gid'] || null;
      if (c) return c;
      const q = new URL(request.url).searchParams.get('guest_id');
      if (q) return q;
      return fallback || null;
    };

    /** SameSite=None + Secure 쿠키 (cross-origin 전송 필수) */
    const guestCookie = (gid) =>
      `bbs_gid=${gid}; Max-Age=${86400 * 365}; Path=/; Secure; HttpOnly; SameSite=None`;

    /** boards 테이블에서 slug → id 조회 (캐시 적용) */
    const getBoardId = async (slug) => {
      const now = Date.now();
      if (BOARD_CACHE && now - BOARD_CACHE_TIME < BOARD_CACHE_TTL) return BOARD_CACHE[slug];
      const res = await supabase('/rest/v1/boards?select=id,slug');
      if (!res.ok) throw new Error('board_fetch_failed');
      const boards = await res.json();
      BOARD_CACHE = Object.fromEntries(boards.map(b => [b.slug, b.id]));
      BOARD_CACHE_TIME = now;
      return BOARD_CACHE[slug];
    };

    // ── HMAC 토큰 유틸
    const b64u = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const enc  = (s)  => new TextEncoder().encode(s);

    async function hmacSign(secret, msg) {
      const key = await crypto.subtle.importKey('raw', enc(secret), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
      const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc(msg)));
      return b64u(sig);
    }
    async function makeAdminToken(ttlSec = 12*60*60) {
      const exp     = Math.floor(Date.now()/1000) + ttlSec;
      const payload = b64u(enc(JSON.stringify({ exp })));
      const sig     = await hmacSign(env.ADMIN_TOKEN_SECRET, payload);
      return `${payload}.${sig}`;
    }
    async function verifyAdminToken(token) {
      try {
        const [payload, sig] = String(token||'').split('.');
        if (!payload || !sig) return false;
        const expected = await hmacSign(env.ADMIN_TOKEN_SECRET, payload);
        if (expected !== sig) return false;
        const { exp } = JSON.parse(new TextDecoder().decode(
          Uint8Array.from(atob(payload.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0))
        ));
        return typeof exp === 'number' && Math.floor(Date.now()/1000) < exp;
      } catch { return false; }
    }

    /** Bearer 토큰으로 관리자 인증 (X-Admin-Key fallback 포함) */
    const getBearer = () => (request.headers.get('Authorization')||'').replace(/^Bearer\s+/i,'');
    const isAdmin   = async () => {
      const bearer = getBearer();
      if (bearer) return await verifyAdminToken(bearer);
      // fallback: 기존 X-Admin-Key (마이그레이션 기간용)
      return !!(env.ADMIN_KEY && request.headers.get('X-Admin-Key') === env.ADMIN_KEY);
    };
    /** Gemini API 호출 - Cloudflare AI Gateway 경유 (한국 리전 우회) */
    const geminiGenerate = async (prompt, maxTokens = 512) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;
      const res = await fetch(
        url,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: '당신은 JSON만 출력하는 어시스턴트입니다. 어떤 경우에도 JSON 외의 텍스트, 설명, 마크다운을 출력하지 마세요.' }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, maxOutputTokens: maxTokens },
          }),
        }
      );
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`gemini_error: ${res.status} ${errText}`);
      }
      const data = await res.json();
      const raw   = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!raw) throw new Error(`gemini_empty: ${JSON.stringify(data).slice(0, 200)}`);
      // 백틱·설명문 제거 후 JSON 추출
      const stripped = raw.replace(/```json|```/gi, '').trim();
      const jsonStart = stripped.indexOf('{');
      if (jsonStart === -1) throw new Error(`gemini_parse_error: ${stripped.slice(0, 200)}`);
      const jsonStr = stripped.slice(jsonStart);
      // 1차: 정상 파싱
      try { return JSON.parse(jsonStr); } catch {}
      // 2차: 마지막 } 까지만 잘라서 파싱
      const lb = jsonStr.lastIndexOf('}');
      if (lb > 0) { try { return JSON.parse(jsonStr.slice(0, lb + 1)); } catch {} }
      // 3차: 필드별 정규식 추출 (잘린 경우 최후 수단)
      const ef = key => { const m = jsonStr.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)')); return m ? m[1] : ''; };
      const title = ef('title'), body = ef('body'), comment = ef('comment');
      if (title || body || comment) return { title, body, comment };
      throw new Error(`gemini_parse_error: ${jsonStr.slice(0, 200)}`);
    };



    // =====================================================
    // 라우팅
    // =====================================================

    // ── 헬스체크 ─────────────────────────────────────
    if ((path === '/' || path === '/health') && request.method === 'GET') {
      return json({ ok: true, service: 'rainbowkidz-api-beta', version: '0.1.0-beta' });
    }

    // =====================================================
    // 게스트 인증
    // =====================================================

    // POST /api/v1/guest/init - 게스트 ID 쿠키 발급
    if (path === '/api/v1/guest/init' && request.method === 'POST') {
      const body = await bodyJson();
      // 쿠키/쿼리/바디(existing_gid) 순으로 게스트 식별
      let gid = getGuestId(body?.existing_gid || body?.guest_id || null);
// 쿠키가 없으면 새 UUID 발급 (DB 저장 없이 쿠키만)
      if (!gid) {
        gid = crypto.randomUUID();
        return json({ ok: true, guest_id: gid, has_nickname: false, is_new: true }, 200, {
          'Set-Cookie': guestCookie(gid),
        });
      }

      // 이미 쿠키 있으면 닉네임 보유 여부 확인
      const res = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}`);
      if (!res.ok) return bad('supabase_error', 502);
      const rows = await res.json();
      return json({ ok: true, guest_id: gid, has_nickname: rows.length > 0 && !!rows[0].nickname });
    }

    // GET /api/v1/me - 내 게스트 정보 조회
    if (path === '/api/v1/me' && request.method === 'GET') {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, guest: null });
      const res = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked,image_url&id=eq.${gid}&limit=1`);
      if (!res.ok) return bad('supabase_error', 502);
      const rows = await res.json();
      return json({ ok: true, guest: rows[0] || null });
    }

    // POST /api/v1/guest/nickname - 닉네임 등록/변경 (7일 쿨다운)
    if (path === '/api/v1/guest/nickname' && request.method === 'POST') {
      const body = await bodyJson();
      let gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad('guest_not_initialized', 401);

      // 닉네임 요청 제한: 1분에 5회 (처음 설정하는 경우도 있으므로 넉넉하게)
      if (!rateCheck(`nick:ip:${clientIP()}`, 5, 60_000)) return bad('rate_limit_ip', 429);

      const err = validateNick(body?.nickname);
      if (err) return bad(err);
      const nickname = body.nickname.trim();

      // 처음 닉네임 설정인지 확인 (DB에 없으면 처음 → 쿨다운 건너뜀)
      const existRes = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}&limit=1`);
      const existRows = existRes.ok ? await existRes.json() : [];
      const alreadyHasNick = existRows.length > 0 && !!existRows[0].nickname;

      if (alreadyHasNick) {
        // 기존 닉네임 있을 때만 7일 쿨다운 체크
        const coolRes = await supabase('/rest/v1/rpc/can_change_nickname', {
          method: 'POST',
          body: JSON.stringify({ p_guest_id: gid, p_cooldown_days: 7 }),
        });
        if (coolRes.ok && !(await coolRes.json())) return bad('nickname_cooldown_7days', 429);
      }

      // guests upsert
      const upsertRes = await supabase('/rest/v1/guests?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({
          id: gid, nickname,
          last_seen_at: new Date().toISOString(),
          nickname_changed_at: new Date().toISOString(),
        }),
      });
      if (!upsertRes.ok) {
        const errText = await upsertRes.text();
        // 409 / duplicate key → 이미 다른 guest_id가 같은 닉네임을 사용 중
        if (upsertRes.status === 409 || errText.includes('duplicate') || errText.includes('unique') || errText.includes('already exists')) {
          return bad('nickname_taken', 409);
        }
        return bad(`supabase_error: ${upsertRes.status} ${errText.slice(0, 200)}`, 502);
      }
      const rows = await upsertRes.json();
      return json({ ok: true, guest_id: gid, nickname: rows?.[0]?.nickname ?? nickname });
    }

    // =====================================================
    // 캐릭터
    // =====================================================

    // GET /api/v1/characters - 전체 캐릭터 목록 (점수순 정렬)
    if (path === '/api/v1/characters' && request.method === 'GET') {
      // 모든 필드 조회 (admin.html 프로필 편집에 필요)
      const res = await supabase(
        '/rest/v1/system_users?select=id,slug,display_name,emoji,group_type,animal_type,gender,birthday,age,mbti,personality,likes,dislikes,hobby,secret,speech_style,image_url,color,response_speed,created_at&order=id.asc'
      );
      if (!res.ok) return bad('supabase_error', 502);
      const chars = await res.json();

      // 각 캐릭터의 활동 통계 계산 (게시글 수, 조회수, 댓글 수)
      const scored = await Promise.all(chars.map(async (c) => {
        const statsRes = await supabase(
          `/rest/v1/posts?select=view_count,comment_count&system_user_id=eq.${c.id}&deleted_at=is.null`
        );
        const posts = statsRes.ok ? await statsRes.json() : [];
        const postCount    = posts.length;
        const viewCount    = posts.reduce((s, p) => s + (p.view_count    || 0), 0);
        const commentCount = posts.reduce((s, p) => s + (p.comment_count || 0), 0);
        // 활동 점수 (게시글 40% + 댓글 30% + 조회 30%)
        const score = postCount * 0.4 + commentCount * 0.3 + viewCount * 0.3;
        return { ...c, post_count: postCount, view_count: viewCount, comment_count: commentCount, score };
      }));

      scored.sort((a, b) => b.score - a.score);
      return json({ ok: true, characters: scored });
    }

    // GET /api/v1/characters/:id/posts - 특정 캐릭터의 게시글 목록
    const charPostsMatch = path.match(/^\/api\/v1\/characters\/(\d+)\/posts$/);
    if (charPostsMatch && request.method === 'GET') {
      const id     = charPostsMatch[1];
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '20'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count&system_user_id=eq.${id}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, posts: await res.json(), limit, offset });
    }

    // =====================================================
    // 피드 / 공지 / 게시판 미리보기
    // =====================================================


    // GET /api/v1/timeline - 통합 피드 (캐릭터 + 이야기판 게시글 혼합)
    // sort=latest(기본) | popular (야르*3 + 댓글*2 + 조회*0.1 점수순)
    if (path === '/api/v1/timeline' && request.method === 'GET') {
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '20'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);
      const sort   = url.searchParams.get('sort') === 'popular' ? 'popular' : 'latest';

      const myGid = getGuestId();
      const SELECT = 'id,title,body,created_at,view_count,comment_count,author_type,is_notice,system_user_id,guest_id,media_url,system_users(display_name,emoji,image_url),guests(nickname,image_url)';

      let rows, total;

      if (sort === 'latest') {
        // 최신순: DB 레벨 페이징 (created_at.desc, id.desc 타이브레이커)
        const [dataRes, countRes] = await Promise.all([
          supabase(`/rest/v1/posts?select=${SELECT}&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=created_at.desc,id.desc&limit=${limit}&offset=${offset}`),
          supabase(`/rest/v1/posts?select=id&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})`, { headers: { Prefer: 'count=exact' } }),
        ]);
        if (!dataRes.ok) return bad('supabase_error', 502);
        rows = await dataRes.json();
        total = parseInt(countRes.headers?.get('Content-Range')?.split('/')[1] || '0') || rows.length + offset;
      } else {
        // 인기순: 최근 300개 가져와서 점수 정렬 후 페이징
        const dataRes = await supabase(
          `/rest/v1/posts?select=${SELECT}&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=created_at.desc,id.desc&limit=300`
        );
        if (!dataRes.ok) return bad('supabase_error', 502);
        rows = await dataRes.json();
        total = rows.length;
      }

      // yar_count 일괄 조회
      const ids = rows.map(p => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(',')})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach(y => { yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1; });
        }
      }

      let posts = rows.map(p => ({
        id:             p.id,
        title:          p.title,
        body:           p.body,
        created_at:     p.created_at,
        view_count:     p.view_count    || 0,
        comment_count:  p.comment_count || 0,
        yar_count:      yarMap[p.id]    || 0,
        author_type:    p.author_type,
        is_mine:        !!(myGid && p.guest_id && p.guest_id === myGid),
        character_name:      p.system_users?.display_name || null,
        character_emoji:     p.system_users?.emoji        || null,
        character_image_url: p.system_users?.image_url    || null,
        system_user_id:      p.system_user_id             || null,
        nickname:            p.guests?.nickname           || null,
        guest_image_url:     p.guests?.image_url          || null,
      }));

      if (sort === 'popular') {
        posts.sort((a, b) => {
          const sa = a.yar_count * 3 + a.comment_count * 2 + a.view_count * 0.1;
          const sb = b.yar_count * 3 + b.comment_count * 2 + b.view_count * 0.1;
          return sb - sa;
        });
        posts = posts.slice(offset, offset + limit);
      }

      return json({ ok: true, posts, total, limit, offset, sort });
    }

    // GET /api/v1/feed - 캐릭터(시스템 유저) 게시글 피드
    if (path === '/api/v1/feed' && request.method === 'GET') {
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '20'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);

      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count,system_user_id,system_users(display_name,emoji)&author_type=eq.system&is_notice=eq.false&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const posts = await res.json();

      // 야르~ 수 일괄 조회
      const ids = posts.map(p => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(',')})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach(y => { yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1; });
        }
      }

      return json({
        ok: true,
        posts: posts.map(p => ({
          id:             p.id,
          title:          p.title,
          body:           p.body,
          created_at:     p.created_at,
          view_count:     p.view_count    || 0,
          comment_count:  p.comment_count || 0,
          yar_count:      yarMap[p.id]    || 0,
          system_user_id: p.system_user_id,
          character_name:  p.system_users?.display_name,
          character_emoji: p.system_users?.emoji,
        })),
        limit, offset,
      });
    }

    // GET /api/v1/notices - 공지사항 목록
    if (path === '/api/v1/notices' && request.method === 'GET') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '3'), 20);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,media_url,system_users(display_name,emoji)&is_notice=eq.true&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const notices = await res.json();
      return json({
        ok: true,
        notices: notices.map(n => ({
          id: n.id, title: n.title, body: n.body, created_at: n.created_at,
          media_url: n.media_url || null,
          author: n.system_users?.display_name, author_emoji: n.system_users?.emoji,
        })),
      });
    }

    // GET /api/v1/boards/free/preview - 자유게시판 최근 글 미리보기
    if (path === '/api/v1/boards/free/preview' && request.method === 'GET') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '3'), 10);
      // 'classroom' slug가 자유게시판 역할
      const boardId = await getBoardId('classroom');
      if (!boardId) return bad('board_not_found', 404);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,comment_count,guests(nickname)&board_id=eq.${boardId}&author_type=eq.guest&deleted_at=is.null&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const posts = await res.json();
      return json({
        ok: true,
        posts: posts.map(p => ({
          id: p.id, title: p.title, body: p.body,
          created_at: p.created_at, comment_count: p.comment_count,
          nickname: p.guests?.nickname,
        })),
      });
    }

    // =====================================================
    // 내 글 / 내 댓글 (마이페이지용)
    // =====================================================

    // POST /api/v1/guest/upload-image - 마이페이지 프로필 이미지 업로드
    if (path === '/api/v1/guest/upload-image' && request.method === 'POST') {
      // multipart 요청이므로 formData 먼저 파싱 후 guest_id 폴백
      const formData = await request.formData();
      const gid = getGuestId() || formData.get('guest_id') || null;
      if (!gid) return bad('guest_not_initialized', 401);

      const file = formData.get('image');
      if (!file) return bad('missing_image');
      if (file.size > 5 * 1024 * 1024) return bad('file_too_large_5mb');

      const ext      = (file.name || 'img').split('.').pop().toLowerCase() || 'jpg';
      const filename = `guests/${gid}.${ext}`;
      const buffer   = await file.arrayBuffer();

      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            'Content-Type': file.type || 'image/jpeg',
            'x-upsert': 'true',
          },
          body: buffer,
        }
      );
      if (!upRes.ok) { const t = await upRes.text(); return bad(`storage_upload_failed: ${t}`, 502); }

      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;

      // guests 테이블 upsert (닉네임 없는 게스트도 이미지 저장 가능하도록)
      await supabase('/rest/v1/guests?on_conflict=id', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ id: gid, image_url: imageUrl, last_seen_at: new Date().toISOString() }),
      });

      return json({ ok: true, image_url: imageUrl });
    }

    // POST /api/v1/guest/upload-post-image - 게시글 이미지 업로드
    if (path === '/api/v1/guest/upload-post-image' && request.method === 'POST') {
      const formData = await request.formData();
      const gid = getGuestId() || formData.get('guest_id') || null;
      if (!gid) return bad('guest_not_initialized', 401);

      const file = formData.get('image');
      if (!file) return bad('missing_image');
      if (file.size > 5 * 1024 * 1024) return bad('file_too_large_5mb');

      const ext      = (file.name || 'img').split('.').pop().toLowerCase() || 'jpg';
      const filename = `posts/${gid}_${Date.now()}.${ext}`;
      const buffer   = await file.arrayBuffer();

      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            'Content-Type': file.type || 'image/jpeg',
            'x-upsert': 'true',
          },
          body: buffer,
        }
      );
      if (!upRes.ok) { const t = await upRes.text(); return bad(`storage_upload_failed: ${t}`, 502); }

      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      return json({ ok: true, image_url: imageUrl });
    }
    if (path === '/api/v1/my/posts' && request.method === 'GET') {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, posts: [] });
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '30'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count&guest_id=eq.${gid}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const posts = await res.json();
      // yar_count 일괄 조회
      const ids = posts.map(p => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(',')})`);
        if (yrRes.ok) { (await yrRes.json()).forEach(y => { yarMap[y.post_id] = (yarMap[y.post_id]||0)+1; }); }
      }
      return json({ ok: true, posts: posts.map(p => ({ ...p, yar_count: yarMap[p.id]||0 })) });
    }

    // GET /api/v1/my/comments - 이 기기(guest_id)로 작성한 댓글 목록
    if (path === '/api/v1/my/comments' && request.method === 'GET') {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, comments: [] });
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '30'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,post_id,author_type,system_user_id,system_users(display_name,emoji,image_url),guests(nickname,image_url),posts(id,title,body,comment_count)&guest_id=eq.${gid}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const comments = await res.json();
      return json({ ok: true, comments: comments.map(cm => ({
        id: cm.id, body: cm.body, created_at: cm.created_at,
        post_id: cm.post_id,
        author_type: cm.author_type,
        post_title: cm.posts?.title || cm.posts?.body?.slice(0,30) || '',
        post_comment_count: cm.posts?.comment_count || 0,
        image_url: cm.system_users?.image_url || cm.guests?.image_url || null,
        nickname: cm.guests?.nickname || cm.system_users?.display_name || null,
      }))});
    }

    // =====================================================
    // 자유게시판 (게스트 CRUD)
    // =====================================================

    // GET /api/v1/boards/classroom/posts - 자유게시판 글 목록
    if (path === '/api/v1/boards/classroom/posts' && request.method === 'GET') {
      const limit  = Math.min(parseInt(url.searchParams.get('limit')  || '20'), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset') || '0'),  0);
      const boardId = await getBoardId('classroom');
      if (!boardId) return bad('board_not_found', 404);
      // 항상 created_at.desc로 DB에서 가져오고, popular은 JS에서 재정렬
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,comment_count,view_count,author_type,is_notice,is_pinned,system_user_id,system_users(display_name,emoji,image_url),guests(nickname,image_url)&board_id=eq.${boardId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=is_pinned.desc,created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const posts = await res.json();

      // yar_count 일괄 조회
      const ids = posts.map(p => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(',')})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach(y => { yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1; });
        }
      }

      return json({
        ok: true,
        posts: posts.map(p => ({
          id: p.id, title: p.title, body: p.body,
          created_at: p.created_at, comment_count: p.comment_count,
          view_count: p.view_count, yar_count: yarMap[p.id] || 0,
          is_notice: p.is_notice, is_pinned: p.is_pinned,
          author_type: p.author_type,
          character_name:       p.system_users?.display_name,
          character_emoji:      p.system_users?.emoji,
          character_image_url:  p.system_users?.image_url,
          nickname:             p.guests?.nickname,
          guest_image_url:      p.guests?.image_url || null,
        })),
        limit, offset,
      });
    }

    // GET /api/v1/posts/:id - 게시글 상세 + 댓글
    const postDetailMatch = path.match(/^\/api\/v1\/posts\/(\d+)$/);
    if (postDetailMatch && request.method === 'GET') {
      const postId = postDetailMatch[1];
      const [pRes, cRes] = await Promise.all([
        supabase(`/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count,author_type,is_notice,system_user_id,media_url,system_users(display_name,emoji,image_url),guests(nickname,image_url)&id=eq.${postId}&deleted_at=is.null&limit=1`),
        supabase(`/rest/v1/comments?select=id,body,created_at,author_type,nickname,guest_id,system_users(display_name,emoji,image_url),guests(image_url)&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})&order=created_at.asc&limit=200`),
      ]);
      if (!pRes.ok) return bad('supabase_error', 502);
      const pRows = await pRes.json();
      if (!pRows.length) return bad('post_not_found', 404);
      const p = pRows[0];

      // 야르~ 수
      const yrRes = await supabase(`/rest/v1/post_likes?select=id&post_id=eq.${postId}`);
      const yarCount = yrRes.ok ? (await yrRes.json()).length : 0;

      // 실제 노출 댓글 수 (scheduled_at 필터 적용 후 실제 count)
      const realCntRes = await supabase(
        `/rest/v1/comments?select=id&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${new Date().toISOString()})`
      );
      const realCommentCount = realCntRes.ok ? (await realCntRes.json()).length : p.comment_count;

      return json({
        ok: true,
        post: {
          id: p.id, title: p.title, body: p.body,
          created_at: p.created_at, view_count: p.view_count,
          comment_count: realCommentCount, yar_count: yarCount,
          is_notice: p.is_notice, author_type: p.author_type,
          character_name:      p.system_users?.display_name || null,
          character_emoji:     p.system_users?.emoji         || null,
          character_image_url: p.system_users?.image_url     || null,
          nickname:            p.guests?.nickname            || null,
          guest_image_url:     p.guests?.image_url          || null,
          media_url:           p.media_url                  || null,
        },
        comments: cRes.ok ? await cRes.json() : [],
      });
    }

    // POST /api/v1/posts/:id/view - 조회수 +1 (Atomic RPC)
    const postViewMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/view$/);
    if (postViewMatch && request.method === 'POST') {
      const postId = postViewMatch[1];
      const res = await supabase('/rest/v1/rpc/increment_post_view', {
        method: 'POST',
        body: JSON.stringify({ post_id: Number(postId) }),
      });
      if (!res.ok) {
        // RPC 미존재/실패 시 fallback: 읽고 +1 (원자적이진 않지만 동작 보장)
        const getRes = await supabase(
          `/rest/v1/posts?select=view_count&id=eq.${postId}&deleted_at=is.null&limit=1`
        );
        if (!getRes.ok) return bad('supabase_error', 502);
        const rows = await getRes.json();
        if (!rows.length) return bad('post_not_found', 404);
        await supabase(`/rest/v1/posts?id=eq.${postId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ view_count: (rows[0].view_count || 0) + 1 }),
        });
      }
      return json({ ok: true });
    }

    // POST /api/v1/posts - 게스트 글 작성
    if (path === '/api/v1/posts' && request.method === 'POST') {
      const body = await bodyJson();
      const gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad('guest_not_initialized', 401);

      // 요청 제한: 게스트 1회/20초, IP 3회/10분
      if (!rateCheck(`post:${gid}`,        1, 20_000))  return bad('rate_limit_post', 429);
      if (!rateCheck(`post:ip:${clientIP()}`, 3, 600_000)) return bad('rate_limit_ip', 429);

      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad('supabase_error', 502);
      const gRows = await gRes.json();
      // 게스트 행 없거나 닉네임 없으면 거부
      if (!gRows.length || !gRows[0].nickname) return bad('nickname_required', 403);
      if (gRows[0].is_blocked) return bad('user_blocked', 403);

      const title    = sanitize(body?.title  || '').slice(0, 80);
      const content  = sanitize(body?.body   || '').slice(0, 5000);
      const mediaUrl = body?.media_url ? String(body.media_url).slice(0, 1000) : null;
      if (content.length < 5) return bad('body_too_short');

      // 금지어 체크
      const bannedInPost = await checkBannedWords(title + ' ' + content);
      if (bannedInPost) return bad(`banned_word: "${bannedInPost}"`, 400);

      const boardId = await getBoardId('classroom');
      if (!boardId) return bad('board_not_found', 404);

      const postData = { board_id: boardId, author_type: 'guest', guest_id: gid, title, body: content };
      if (mediaUrl) postData.media_url = mediaUrl;

      const pRes = await supabase('/rest/v1/posts', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(postData),
      });
      if (!pRes.ok) return bad('supabase_error', 502);
      const savedPost = (await pRes.json())[0];

      // 새 글 작성 시에도 자동 캐릭터 댓글 예약 (백그라운드)
      if (env.GEMINI_API_KEY && ctx && savedPost?.id) {
        ctx.waitUntil(autoScheduleComments(savedPost.id, savedPost, env, supabase, geminiGenerate));
      }

      return json({ ok: true, post: savedPost }, 201);
    }

    // DELETE /api/v1/posts/:id - 본인 글 삭제 (소프트 삭제)
    if (postDetailMatch && request.method === 'DELETE') {
      const postId = postDetailMatch[1];
      const gid = getGuestId();
      if (!gid) return bad('guest_not_initialized', 401);
      const pRes = await supabase(`/rest/v1/posts?select=id,guest_id&id=eq.${postId}&deleted_at=is.null&limit=1`);
      if (!pRes.ok) return bad('supabase_error', 502);
      const rows = await pRes.json();
      if (!rows.length)              return bad('post_not_found', 404);
      if (rows[0].guest_id !== gid)  return bad('not_your_post', 403);
      await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      return json({ ok: true });
    }

    // =====================================================
    // 야르~ (좋아요)
    // =====================================================

    // GET /api/v1/posts/:id/yars - 야르~한 사람 목록
    const yarListMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/yars$/);
    if (yarListMatch && request.method === 'GET') {
      const postId = yarListMatch[1];
      // post_likes에서 guest_id 가져온 뒤 guests 테이블과 조인
      const res = await supabase(
        `/rest/v1/post_likes?select=guest_id,nickname,created_at,guests(nickname,image_url)&post_id=eq.${postId}&order=created_at.desc`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const rows = await res.json();
      const yarers = rows
        .filter(r => r.guests?.nickname || r.nickname) // 닉네임 없는 레거시 데이터 제외 (캐릭터 야르는 nickname 컬럼 사용)
        .map(r => ({ nickname: r.guests?.nickname || r.nickname, image_url: r.guests?.image_url || null, created_at: r.created_at }));
      return json({ ok: true, yarers, total: rows.length });
    }

    // GET /api/v1/comments/:id/likes - 댓글 야르~ 수 + 내 좋아요 여부
    const cmtLikeGetMatch = path.match(/^\/api\/v1\/comments\/(\d+)\/likes$/);
    if (cmtLikeGetMatch && request.method === 'GET') {
      const cmtId = cmtLikeGetMatch[1];
      const gid   = url.searchParams.get('guest_id') || null;
      const res = await supabase(`/rest/v1/comment_likes?select=guest_id&comment_id=eq.${cmtId}`);
      if (!res.ok) return bad('supabase_error', 502);
      const rows  = await res.json();
      const count = rows.length;
      const liked = gid ? rows.some(r => r.guest_id === gid) : false;
      return json({ ok: true, count, liked });
    }

    // POST /api/v1/comments/:id/like - 댓글 야르~ 추가
    // DELETE /api/v1/comments/:id/like - 댓글 야르~ 취소
    const cmtLikeMatch = path.match(/^\/api\/v1\/comments\/(\d+)\/like$/);
    if (cmtLikeMatch && (request.method === 'POST' || request.method === 'DELETE')) {
      const cmtId = cmtLikeMatch[1];
      const body  = await bodyJson();
      const gid   = getGuestId(body?.guest_id || null);
      if (!gid) return bad('guest_not_initialized', 401);
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad('supabase_error', 502);
      const gRows = await gRes.json();
      if (!gRows.length || !gRows[0].nickname) return bad('nickname_required', 403);
      if (gRows[0].is_blocked) return bad('user_blocked', 403);

      if (request.method === 'POST') {
        // upsert (중복 무시)
        const ins = await supabase('/rest/v1/comment_likes', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify({ comment_id: Number(cmtId), guest_id: gid }),
        });
        if (!ins.ok && ins.status !== 409) return bad('supabase_error', 502);
      } else {
        const del = await supabase(`/rest/v1/comment_likes?comment_id=eq.${cmtId}&guest_id=eq.${gid}`, {
          method: 'DELETE', headers: { Prefer: 'return=minimal' },
        });
        if (!del.ok) return bad('supabase_error', 502);
      }
      // 최신 카운트 반환
      const cntRes = await supabase(`/rest/v1/comment_likes?select=id&comment_id=eq.${cmtId}`);
      const count  = cntRes.ok ? (await cntRes.json()).length : 0;
      return json({ ok: true, count, liked: request.method === 'POST' });
    }

    // POST /api/v1/posts/:id/yar - 야르~ 추가
    // DELETE /api/v1/posts/:id/yar - 야르~ 취소
    // [업데이트] nickname → guest_id 기반으로 중복 방지 (닉네임 변경해도 중복 야르~ 방지)
    const yarMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/yar$/);
    if (yarMatch && (request.method === 'POST' || request.method === 'DELETE')) {
      const postId = yarMatch[1];
      const gid    = getGuestId();
      if (!gid) return bad('guest_not_initialized', 401);

      // 닉네임 보유 여부 확인 (닉네임 없이는 야르~ 불가)
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}&limit=1`);
      const gRows = gRes.ok ? await gRes.json() : [];
      if (!gRows.length || !gRows[0].nickname) return bad('nickname_required', 401);

      // 야르~ 요청 제한: 1분에 30회
      if (!rateCheck(`yar:${gid}`, 30, 60_000)) return bad('rate_limit_yar', 429);

      if (request.method === 'POST') {
        // guest_id 기반 중복 무시 삽입
        await supabase('/rest/v1/post_likes', {
          method: 'POST',
          headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
          body: JSON.stringify({ post_id: Number(postId), guest_id: gid }),
        });
      } else {
        // guest_id 기반 삭제
        await supabase(`/rest/v1/post_likes?post_id=eq.${postId}&guest_id=eq.${gid}`, {
          method: 'DELETE',
          headers: { Prefer: 'return=minimal' },
        });
      }

      // 최신 야르~ 수 반환
      const countRes = await supabase(`/rest/v1/post_likes?select=id&post_id=eq.${postId}`);
      const yarCount = countRes.ok ? (await countRes.json()).length : 0;
      return json({ ok: true, yar_count: yarCount });
    }

    // =====================================================
    // 댓글
    // =====================================================

    // GET /api/v1/posts/:id/comments - 댓글 목록 (scheduled_at <= 현재 시간만 노출)
    const listCommentMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/comments$/);
    if (listCommentMatch && request.method === 'GET') {
      const postId = listCommentMatch[1];
      const limit  = Math.min(parseInt(url.searchParams.get('limit') || '100'), 200);
      const now    = new Date().toISOString();
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,author_type,nickname,system_users(display_name,emoji,image_url)&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${now})&order=created_at.asc&limit=${limit}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, comments: await res.json() });
    }

    // POST /api/v1/posts/:id/comments - 게스트 댓글 작성
    const createCommentMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/comments$/);
    if (createCommentMatch && request.method === 'POST') {
      const postId = createCommentMatch[1];
      const body   = await bodyJson();
      const gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad('guest_not_initialized', 401);

      // 요청 제한: 게스트 1회/5초, IP 10회/분
      if (!rateCheck(`comment:${gid}`,          1,  5_000)) return bad('rate_limit_comment', 429);
      if (!rateCheck(`comment:ip:${clientIP()}`, 10, 60_000)) return bad('rate_limit_ip', 429);

      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad('supabase_error', 502);
      const gRows = await gRes.json();
      if (!gRows.length)       return bad('nickname_required', 403);
      if (gRows[0].is_blocked) return bad('user_blocked', 403);

      // 게시글 존재 확인
      const pRes = await supabase(`/rest/v1/posts?select=id&id=eq.${postId}&deleted_at=is.null&limit=1`);
      if (!pRes.ok || !(await pRes.json()).length) return bad('post_not_found', 404);

      const content = sanitize(body?.body || '').slice(0, 1000);
      if (content.length < 1) return bad('comment_too_short');

      // 금지어 체크
      const bannedInCmt = await checkBannedWords(content);
      if (bannedInCmt) return bad(`banned_word: "${bannedInCmt}"`, 400);

      const cRes = await supabase('/rest/v1/comments', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          post_id: Number(postId), author_type: 'guest',
          guest_id: gid, nickname: gRows[0].nickname, body: content,
        }),
      });
      if (!cRes.ok) return bad('supabase_error', 502);
      const savedComment = (await cRes.json())[0];

      // comment_count +1 (Atomic RPC)
      await supabase('/rest/v1/rpc/increment_post_comment', {
        method: 'POST', body: JSON.stringify({ post_id: Number(postId) }),
      });

      return json({ ok: true, comment: savedComment }, 201);
    }

    // DELETE /api/v1/comments/:id - 본인 댓글 삭제
    const deleteCommentMatch = path.match(/^\/api\/v1\/comments\/(\d+)$/);
    if (deleteCommentMatch && request.method === 'DELETE') {
      const commentId = deleteCommentMatch[1];
      const gid = getGuestId();
      if (!gid) return bad('guest_not_initialized', 401);
      const cRes = await supabase(`/rest/v1/comments?select=id,guest_id&id=eq.${commentId}&deleted_at=is.null&limit=1`);
      if (!cRes.ok) return bad('supabase_error', 502);
      const rows = await cRes.json();
      if (!rows.length)              return bad('comment_not_found', 404);
      if (rows[0].guest_id !== gid)  return bad('not_your_comment', 403);
      const delCmt = await supabase(`/rest/v1/comments?id=eq.${commentId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      // comment_count -1 (Atomic RPC)
      await supabase('/rest/v1/rpc/decrement_post_comment', {
        method: 'POST', body: JSON.stringify({ post_id: Number(rows[0].post_id) }),
      });
      return json({ ok: true });
    }

    // =====================================================
    // 시스템 (관리자 전용)
    // =====================================================

    // POST /api/v1/admin/login - 관리자 로그인 (HMAC 토큰 발급)
    if (path === '/api/v1/admin/login' && request.method === 'POST') {
      const ip = clientIP();
      if (!rateCheck(`adminlogin:${ip}`, 10, 60_000)) return bad('rate_limit', 429);
      const body = await bodyJson();
      const pw = String(body?.password || '');
      if (!env.ADMIN_PW || !env.ADMIN_TOKEN_SECRET) return bad('admin_env_missing', 500);
      if (pw !== env.ADMIN_PW) return bad('invalid_password', 401);
      const token = await makeAdminToken();
      return json({ ok: true, token });
    }

    // POST /api/v1/system/posts - 캐릭터 명의 글 작성 (공지 포함)
    if (path === '/api/v1/system/posts' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const body = await bodyJson();
      const systemUserId = body?.system_user_id;
      if (!systemUserId) return bad('system_user_required');

      const title   = sanitize(body?.title || '').slice(0, 80);
      const content = sanitize(body?.body  || '').slice(0, 5000);
      if (content.length < 5) return bad('body_too_short');

      const boardId = await getBoardId('classroom');
      if (!boardId) return bad('board_not_found', 404);

      const pRes = await supabase('/rest/v1/posts', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          board_id: boardId,
          author_type: 'system',
          system_user_id: Number(systemUserId),
          title, body: content,
          content_type: 'system',
          is_notice: body?.is_notice === true,
          media_url: body?.media_url || null,
          scheduled_at: body?.scheduled_at || null,
        }),
      });
      if (!pRes.ok) return bad('supabase_error', 502);
      const savedPost = (await pRes.json())[0];

      // 공지가 아닌 일반 캐릭터 글에만 자동 댓글 예약
      if (savedPost?.id && !body?.is_notice && env.GEMINI_API_KEY) {
        ctx.waitUntil(autoScheduleComments(savedPost.id, savedPost, env, supabase, geminiGenerate));
      }

      return json({ ok: true, post: savedPost }, 201);
    }

    // =====================================================
    // Admin API - AI 생성 / 캐릭터 수정 / 이미지 업로드
    // =====================================================

    // POST /api/v1/admin/generate-post - Gemini로 캐릭터 게시글 생성
    if (path === '/api/v1/admin/generate-post' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      if (!env.GEMINI_API_KEY) return bad('gemini_key_missing', 500);

      const body = await bodyJson();
      const charId = body?.character_id;
      if (!charId) return bad('character_id_required');

      const cRes = await supabase(`/rest/v1/system_users?select=*&id=eq.${charId}&limit=1`);
      if (!cRes.ok) return bad('supabase_error', 502);
      const chars = await cRes.json();
      if (!chars.length) return bad('character_not_found', 404);
      const c = chars[0];

      const rRes = await supabase(
        `/rest/v1/posts?select=title,body&system_user_id=eq.${charId}&deleted_at=is.null&order=created_at.desc&limit=3`
      );
      const recent = rRes.ok ? await rRes.json() : [];
      const recentCtx = recent.length
        ? `\n\n[최근 쓴 글]\n${recent.map(r => `- ${r.title||''}: ${(r.body||'').slice(0,60)}`).join('\n')}`
        : '';

      const prompt = `너는 ${c.display_name}(${c.animal_type||''}, ${c.mbti||''})야.
말투: ${c.speech_style||''}
좋아하는것: ${c.likes||''}${recentCtx}

유치원/어린이집 게시판에 올릴 일상 글을 이 캐릭터 특유의 말투로 써줘.
- 본문: 이 캐릭터답게 3~4문장, 30자 이상, 영어 단어를 자연스럽게 1개 포함 (쉬운 단어, 별도 설명 없이)
- JSON만 출력 (설명/마크다운/백틱 절대 금지)
{"body":"본문"}`;

      try {
        const parsed = await geminiGenerate(prompt, 1500);
        const body = parsed.body || parsed.본문 || parsed.content || Object.values(parsed).find(v => typeof v === 'string') || '';
        if (!body) return bad(`gemini_empty_fields: ${JSON.stringify(parsed)}`, 502);
        return json({ ok: true, post: { title: '', body } });
      } catch (e) { return bad(e.message, 502); }
    }

    // POST /api/v1/admin/generate-comment - Gemini로 댓글 생성
    if (path === '/api/v1/admin/generate-comment' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      if (!env.GEMINI_API_KEY) return bad('gemini_key_missing', 500);

      const body = await bodyJson();
      const { post_id, character_id } = body || {};
      if (!post_id || !character_id) return bad('post_id_and_character_id_required');

      const [postRes, charRes] = await Promise.all([
        supabase(`/rest/v1/posts?select=title,body,system_users(display_name)&id=eq.${post_id}&limit=1`),
        supabase(`/rest/v1/system_users?select=*&id=eq.${character_id}&limit=1`),
      ]);
      if (!postRes.ok || !charRes.ok) return bad('supabase_error', 502);
      const posts = await postRes.json();
      const chars = await charRes.json();
      if (!posts.length) return bad('post_not_found', 404);
      if (!chars.length) return bad('character_not_found', 404);
      const post = posts[0];
      const c    = chars[0];

      const cmtRes = await supabase(
        `/rest/v1/comments?select=body,nickname&post_id=eq.${post_id}&deleted_at=is.null&order=created_at.desc&limit=5`
      );
      const existing = cmtRes.ok ? (await cmtRes.json()).reverse() : [];
      const cmtCtx = existing.length
        ? `\n\n[기존 댓글]\n${existing.map(cm => `- ${cm.nickname||'누군가'}: ${cm.body}`).join('\n')}`
        : '';

      const prompt = `너는 ${c.display_name}(${c.mbti||''})야.
말투: ${c.speech_style||''}

아래 게시글에 이 캐릭터 말투로 댓글을 써줘.
글 제목: ${post.title||''}
글 내용: ${(post.body||'').slice(0,100)}${cmtCtx}

- 댓글: 1~2문장, 15자 이상, 이 캐릭터답게, 영어 단어를 자연스럽게 1개 포함 (쉬운 단어, 설명 없이)
- JSON만 출력 (설명/마크다운/백틱 절대 금지)
{"comment":"댓글내용"}`;

      try {
        const parsed = await geminiGenerate(prompt, 600);
        return json({ ok: true, comment: parsed.comment || '' });
      } catch (e) { return bad(e.message, 502); }
    }

    // POST /api/v1/admin/system-comment - 캐릭터 명의 댓글 게시
    if (path === '/api/v1/admin/system-comment' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const body = await bodyJson();
      const { post_id, system_user_id, body: commentBody } = body || {};
      if (!post_id || !system_user_id || !commentBody) return bad('missing_fields');

      const content = sanitize(commentBody).slice(0, 1000);
      if (!content) return bad('comment_too_short');

      // 캐릭터 이름 조회 (댓글 nickname 필드에 저장)
      const cRes = await supabase(`/rest/v1/system_users?select=display_name&id=eq.${system_user_id}&limit=1`);
      const cRows = cRes.ok ? await cRes.json() : [];
      const nickname = cRows[0]?.display_name || '캐릭터';

      const res = await supabase('/rest/v1/comments', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          post_id: Number(post_id), author_type: 'system',
          system_user_id: Number(system_user_id), nickname, body: content,
          scheduled_at: body?.scheduled_at || null,
        }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      const savedCmt = (await res.json())[0];

      // 즉시 게시인 경우에만 comment_count +1 (Atomic RPC)
      if (!body?.scheduled_at) {
        await supabase('/rest/v1/rpc/increment_post_comment', {
          method: 'POST', body: JSON.stringify({ post_id: Number(post_id) }),
        });
      }
      return json({ ok: true, comment: savedCmt }, 201);
    }

    // DELETE /api/v1/admin/comments/:id - 관리자 댓글 강제 삭제
    const adminDelCommentMatch = path.match(/^\/api\/v1\/admin\/comments\/(\d+)$/);
    if (adminDelCommentMatch && request.method === 'DELETE') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const commentId = adminDelCommentMatch[1];
      // post_id 먼저 조회
      const acRes = await supabase(`/rest/v1/comments?select=id,post_id&id=eq.${commentId}&deleted_at=is.null&limit=1`);
      const acRows = acRes.ok ? await acRes.json() : [];
      const res = await supabase(`/rest/v1/comments?id=eq.${commentId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      // comment_count -1 (Atomic RPC)
      if (acRows.length && acRows[0].post_id) {
        await supabase('/rest/v1/rpc/decrement_post_comment', {
          method: 'POST', body: JSON.stringify({ post_id: Number(acRows[0].post_id) }),
        });
      }
      return json({ ok: true });
    }

    // DELETE /api/v1/admin/posts/:id - 관리자 게시글 강제 삭제
    const adminDelPostMatch = path.match(/^\/api\/v1\/admin\/posts\/(\d+)$/);
    if (adminDelPostMatch && request.method === 'DELETE') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const postId = adminDelPostMatch[1];
      const res = await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true });
    }

    // PATCH /api/v1/admin/posts/:id - 관리자 게시글 수정
    if (adminDelPostMatch && request.method === 'PATCH') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const postId = adminDelPostMatch[1];
      const body   = await bodyJson();
      const title   = sanitize(body?.title  || '').slice(0, 80);
      const content = sanitize(body?.body   || '').slice(0, 5000);
      if (content.length < 5) return bad('body_too_short');
      const res = await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ title, body: content }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true });
    }

    // PATCH /api/v1/admin/characters/:id - 캐릭터 정보 수정
    const adminCharMatch = path.match(/^\/api\/v1\/admin\/characters\/(\d+)$/);
    if (adminCharMatch && request.method === 'PATCH') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const charId = adminCharMatch[1];
      const body   = await bodyJson();

      // 수정 허용 필드 화이트리스트
      const ALLOWED = [
        'display_name','emoji','group_type','animal_type','gender',
        'birthday','age','mbti','personality','likes','dislikes',
        'hobby','secret','speech_style','image_url','color','response_speed',
      ];
      const update = {};
      ALLOWED.forEach(k => { if (body[k] !== undefined) update[k] = body[k] || null; });
      if (!Object.keys(update).length) return bad('no_fields_to_update');

      const res = await supabase(`/rest/v1/system_users?id=eq.${charId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify(update),
      });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true });
    }

    // POST /api/v1/admin/characters - 새 캐릭터 생성
    if (path === '/api/v1/admin/characters' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const body = await bodyJson();
      const display_name = sanitize(body?.display_name || '').slice(0, 30);
      if (display_name.length < 1) return bad('display_name_required');
      const slugBase = display_name.replace(/[^a-zA-Z0-9가-힣]/g, '').slice(0, 10) || 'char';
      const insert = {
        display_name,
        slug:         `${slugBase}-${Date.now()}`,
        emoji:        body?.emoji        || '🙂',
        group_type:   ['kindergarten','daycare','teacher'].includes(body?.group_type) ? body.group_type : 'kindergarten',
        animal_type:  sanitize(body?.animal_type  || '').slice(0, 20) || null,
        gender:       sanitize(body?.gender       || '').slice(0, 10) || null,
        mbti:         sanitize(body?.mbti         || '').slice(0, 10) || null,
        personality:  sanitize(body?.personality  || '').slice(0, 200) || null,
        likes:        sanitize(body?.likes        || '').slice(0, 100) || null,
        dislikes:     sanitize(body?.dislikes     || '').slice(0, 100) || null,
        hobby:        sanitize(body?.hobby        || '').slice(0, 100) || null,
        secret:       sanitize(body?.secret       || '').slice(0, 200) || null,
        speech_style: sanitize(body?.speech_style || '').slice(0, 200) || null,
      };
      const res = await supabase('/rest/v1/system_users', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify(insert),
      });
      if (!res.ok) { const t = await res.text(); return bad(`supabase_error: ${t}`, 502); }
      const created = await res.json();
      return json({ ok: true, character: created[0] }, 201);
    }

    // POST /api/v1/admin/upload-image - 캐릭터 이미지 Supabase Storage 업로드
    if (path === '/api/v1/admin/upload-image' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);

      const formData  = await request.formData();
      const file      = formData.get('image');
      const charId    = formData.get('character_id');
      if (!file || !charId) return bad('missing_image_or_character_id');

      const ext      = (file.name || 'img').split('.').pop().toLowerCase() || 'jpg';
      const filename = `characters/${charId}.${ext}`;
      const buffer   = await file.arrayBuffer();

      // Storage에 업로드 (x-upsert로 덮어쓰기 허용)
      // [Bug fix] apikey 헤더 추가 - Supabase Storage는 Authorization + apikey 둘 다 필요
      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            'Content-Type': file.type || 'image/jpeg',
            'x-upsert': 'true',
          },
          body: buffer,
        }
      );
      if (!upRes.ok) { const t = await upRes.text(); return bad(`storage_upload_failed: ${t}`, 502); }

      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;

      // DB의 image_url 필드도 업데이트 (임시 ID는 건너뜀)
      if (!String(charId).startsWith('temp_')) {
        await supabase(`/rest/v1/system_users?id=eq.${charId}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ image_url: imageUrl }),
        });
      }

      return json({ ok: true, image_url: imageUrl });
    }

    // POST /api/v1/admin/upload-media - 공지 미디어(이미지/동영상/음악) 업로드
    if (path === '/api/v1/admin/upload-media' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const formData = await request.formData();
      const file     = formData.get('file');
      const mediaType = formData.get('type') || 'image'; // image | video | audio
      if (!file) return bad('missing_file');

      const ts  = Date.now();
      const ext = (file.name || 'file').split('.').pop().toLowerCase();
      const filename = `notices/${mediaType}/${ts}.${ext}`;
      const buffer   = await file.arrayBuffer();

      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            'Content-Type': file.type || 'application/octet-stream',
            'x-upsert': 'true',
          },
          body: buffer,
        }
      );
      if (!upRes.ok) { const t = await upRes.text(); return bad(`storage_upload_failed: ${t}`, 502); }
      const url = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      return json({ ok: true, url, type: mediaType });
    }

    // GET /api/v1/admin/posts - 관리자용 전체 게시글 (예약글 포함, 시간 필터 없음)
    if (path === '/api/v1/admin/posts' && request.method === 'GET') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const limit      = Math.min(parseInt(url.searchParams.get('limit') || '50'), 100);
      const authorType = url.searchParams.get('author_type');
      let filter = `&deleted_at=is.null`;
      if (authorType && authorType !== 'all') filter += `&author_type=eq.${authorType}`;
      
      // 🔥 수정 1: select 문에서 존재하지 않는 yar_count 컬럼 제거
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,scheduled_at,author_type,is_notice,comment_count,system_user_id,guest_id,system_users(display_name,emoji),guests(nickname)${filter}&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      const posts = await res.json();

      // 🔥 수정 2: post_likes 테이블에서 야르(좋아요) 갯수를 따로 가져와서 매핑
      const ids = posts.map(p => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(',')})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach(y => { yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1; });
        }
      }

      // 게시글 객체에 yar_count 추가
      const postsWithYar = posts.map(p => ({
        ...p,
        yar_count: yarMap[p.id] || 0
      }));

      return json({ ok: true, posts: postsWithYar });
    }

    // GET /api/v1/admin/notices - 관리자용 공지 목록 (삭제용)
    if (path === '/api/v1/admin/notices' && request.method === 'GET') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20'), 50);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,media_url,system_users(display_name,emoji)&is_notice=eq.true&deleted_at=is.null&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, notices: await res.json() });
    }

    // POST /api/v1/admin/notices - 공지 작성
    if (path === '/api/v1/admin/notices' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const body = await bodyJson();
      const title   = sanitize(body?.title || '').slice(0, 80);
      const content = sanitize(body?.body  || '').slice(0, 5000);
      if (title.length   < 2) return bad('title_too_short');
      if (content.length < 5) return bad('body_too_short');

      // 공지 작성자: body에 character_id가 있으면 사용, 없으면 teacher 그룹 or 첫 캐릭터
      let sysId = body?.character_id ? Number(body.character_id) : null;
      if (!sysId) {
        // teacher 그룹 우선, 없으면 첫 번째
        const cRes = await supabase('/rest/v1/system_users?select=id,group_type&order=id.asc');
        if (!cRes.ok) return bad('supabase_error', 502);
        const chars = await cRes.json();
        if (!chars.length) return bad('no_characters_found');
        const teacher = chars.find(c => c.group_type === 'teacher');
        sysId = (teacher || chars[0]).id;
      }

      const boardId = await getBoardId('classroom');
      if (!boardId) return bad('board_not_found', 404);

      const pRes = await supabase('/rest/v1/posts', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          board_id: boardId, author_type: 'system',
          system_user_id: sysId, title, body: content,
          content_type: 'system', is_notice: true,
          media_url: body?.media_url || null,
        }),
      });
      if (!pRes.ok) return bad('supabase_error', 502);
      return json({ ok: true, post: (await pRes.json())[0] }, 201);
    }

    // DELETE /api/v1/admin/notices/:id - 공지 삭제
    const adminDelNoticeMatch = path.match(/^\/api\/v1\/admin\/notices\/(\d+)$/);
    if (adminDelNoticeMatch && request.method === 'DELETE') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const noticeId = adminDelNoticeMatch[1];
      const res = await supabase(`/rest/v1/posts?id=eq.${noticeId}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ deleted_at: new Date().toISOString() }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true });
    }

    // GET /api/v1/admin/scheduled-comments - 특정 게시글의 미래 예약 댓글 목록
    if (path === '/api/v1/admin/scheduled-comments' && request.method === 'GET') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const postId = url.searchParams.get('post_id');
      if (!postId) return bad('post_id_required');
      const now = new Date().toISOString();
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,scheduled_at,nickname,system_user_id&post_id=eq.${postId}&deleted_at=is.null&scheduled_at.gt.${now}&order=scheduled_at.asc`
      );
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, comments: await res.json() });
    }

    // GET /api/v1/admin/banned-words - 금지어 목록
    if (path === '/api/v1/admin/banned-words' && request.method === 'GET') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const res = await supabase('/rest/v1/banned_words?select=id,word,created_at&order=created_at.desc');
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, words: await res.json() });
    }

    // POST /api/v1/admin/banned-words - 금지어 추가
    if (path === '/api/v1/admin/banned-words' && request.method === 'POST') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const body = await bodyJson();
      const word = sanitize(body?.word || '').trim().slice(0, 50);
      if (!word) return bad('word_required');
      const res = await supabase('/rest/v1/banned_words', {
        method: 'POST',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({ word }),
      });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true, entry: (await res.json())[0] }, 201);
    }

    // DELETE /api/v1/admin/banned-words/:id - 금지어 삭제
    const adminDelWordMatch = path.match(/^\/api\/v1\/admin\/banned-words\/(\d+)$/);
    if (adminDelWordMatch && request.method === 'DELETE') {
      if (!(await isAdmin())) return bad('unauthorized', 401);
      const wordId = adminDelWordMatch[1];
      const res = await supabase(`/rest/v1/banned_words?id=eq.${wordId}`, { method: 'DELETE' });
      if (!res.ok) return bad('supabase_error', 502);
      return json({ ok: true });
    }

    // 매칭된 라우트 없음
    return json({ ok: false, error: 'not_found' }, 404);
  },
};
