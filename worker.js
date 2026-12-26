var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// worker.js
var RATE_LIMITS = /* @__PURE__ */ new Map();
var BOARD_CACHE = null;
var BOARD_CACHE_TIME = 0;
var BOARD_CACHE_TTL = 36e5;
var BANNED_WORDS_CACHE = null;
var BANNED_WORDS_CACHE_TIME = 0;
var ALLOWED_ORIGINS = [
  "https://rainbow.irunaru.com",
  "http://localhost:3000",
  "http://localhost:8080"
];
async function autoScheduleComments(postId, postInfoHint, env, supabase, geminiGenerate) {
  try {
    const [postInfoRes, charsRes] = await Promise.all([
      supabase(`/rest/v1/posts?select=id,title,body,system_user_id&id=eq.${postId}&limit=1`),
      supabase("/rest/v1/system_users?select=id,display_name,emoji,mbti,speech_style,response_speed&order=id.asc")
    ]);
    if (!postInfoRes.ok) {
      console.error("[autoScheduleComments] \uAE00 \uC815\uBCF4 \uC870\uD68C \uC2E4\uD328:", await postInfoRes.text());
      return;
    }
    if (!charsRes.ok) {
      console.error("[autoScheduleComments] \uCE90\uB9AD\uD130 \uC870\uD68C \uC2E4\uD328:", await charsRes.text());
      return;
    }
    const postInfo = (await postInfoRes.json())[0] || postInfoHint;
    const allChars = await charsRes.json();
    if (!allChars.length) return;
    const selected = allChars.filter((c) => c.id !== postInfo?.system_user_id).sort(() => Math.random() - 0.5).slice(0, 5);
    const cmtCtxRes = await supabase(
      `/rest/v1/comments?select=body,nickname&post_id=eq.${postId}&deleted_at=is.null&order=created_at.desc&limit=5`
    );
    const existingCmts = cmtCtxRes.ok ? (await cmtCtxRes.json()).reverse() : [];
    const cmtCtx = existingCmts.length ? `

[\uAE30\uC874 \uB313\uAE00]
${existingCmts.map((cm) => `- ${cm.nickname || "\uB204\uAD70\uAC00"}: ${cm.body}`).join("\n")}` : "";
    const now = Date.now();
    await Promise.all(selected.map(async (ch, i) => {
      const speed = ch.response_speed || 30;
      const baseMin = speed * (i + 0.5);
      const jitter = (Math.random() - 0.5) * speed * 0.5;
      const delayMs = Math.max((baseMin + jitter) * 60 * 1e3, 6e4);
      const scheduledAt = new Date(now + delayMs).toISOString();
      const pastRes = await supabase(
        `/rest/v1/comments?select=body&system_user_id=eq.${ch.id}&deleted_at=is.null&order=created_at.desc&limit=5`
      );
      const pastCmts = pastRes.ok ? await pastRes.json() : [];
      const pastCtx = pastCmts.length ? `

[${ch.display_name}\uC758 \uCD5C\uADFC \uB313\uAE00 \uC608\uC2DC]
${pastCmts.map((c) => "- " + c.body).join("\n")}` : "";
      const prompt = `\uB108\uB294 ${ch.display_name}(${ch.mbti || ""})\uC57C.
\uB9D0\uD22C: ${ch.speech_style || ""}${pastCtx}

\uC544\uB798 \uAC8C\uC2DC\uAE00\uC5D0 \uC774 \uCE90\uB9AD\uD130 \uB9D0\uD22C\uB85C \uB313\uAE00\uC744 \uC368\uC918.
\uAE00 \uC81C\uBAA9: ${postInfo?.title || ""}
\uAE00 \uB0B4\uC6A9: ${(postInfo?.body || "").slice(0, 100)}${cmtCtx}

- \uB313\uAE00: 1~2\uBB38\uC7A5, 15\uC790 \uC774\uC0C1, \uC774 \uCE90\uB9AD\uD130\uB2F5\uAC8C, \uD55C\uAD6D\uC5B4\uB85C\uB9CC
- JSON\uB9CC \uCD9C\uB825 (\uC124\uBA85/\uB9C8\uD06C\uB2E4\uC6B4/\uBC31\uD2F1 \uC808\uB300 \uAE08\uC9C0)
{"comment":"\uB313\uAE00\uB0B4\uC6A9"}`;
      try {
        let commentBody = "";
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !commentBody; attempt++) {
          try {
            const parsed = await geminiGenerate(prompt, 500);
            commentBody = parsed.comment || "";
            if (!commentBody) throw new Error("empty_comment");
          } catch (err) {
            lastErr = err;
            console.error("[autoScheduleComments] charId=" + ch.id + " attempt=" + (attempt + 1) + " error:", err?.message || err);
            if (attempt < 2) await new Promise((r) => setTimeout(r, attempt === 0 ? 2000 : 5000));
          }
        }
        if (!commentBody) throw lastErr || new Error("empty_comment");
        const insRes = await supabase("/rest/v1/comments", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            post_id: Number(postId),
            author_type: "system",
            system_user_id: ch.id,
            nickname: ch.display_name,
            body: commentBody,
            scheduled_at: scheduledAt
          })
        });
        if (!insRes.ok) throw new Error("comment_insert_failed: " + insRes.status);
      } catch (e) {
        console.error("[autoScheduleComments] charId=" + ch.id + " error:", e?.message || e);
      }
    }));
  } catch (e) {
    console.error("[autoScheduleComments] fatal:", e?.message || e);
  }
}
__name(autoScheduleComments, "autoScheduleComments");
async function recountCommentCounts(supabase) {
  try {
    const pRes = await supabase("/rest/v1/posts?select=id,comment_count&deleted_at=is.null&order=created_at.desc&limit=100");
    if (!pRes.ok) return;
    const posts = await pRes.json();
    if (!posts.length) return;
    const ids = posts.map((p) => p.id);
    const cRes = await supabase(`/rest/v1/comments?select=post_id&post_id=in.(${ids.join(",")})&deleted_at=is.null&limit=10000`);
    if (!cRes.ok) return;
    const counts = {};
    (await cRes.json()).forEach((c) => {
      counts[c.post_id] = (counts[c.post_id] || 0) + 1;
    });
    for (const p of posts) {
      const real = counts[p.id] || 0;
      if (real !== (p.comment_count || 0)) {
        await supabase(`/rest/v1/posts?id=eq.${p.id}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ comment_count: real })
        });
      }
    }
  } catch (e) {
    console.error("[recount] error:", e?.message || e);
  }
}
async function autoPostDaily(env, supabase, geminiGenerate) {
  const nowKST = new Date(Date.now() + 9 * 60 * 60 * 1e3);
  const todayKST = nowKST.toISOString().slice(0, 10);
  const hourKST = nowKST.getUTCHours();
  console.log(`[autoPost] KST ${hourKST}\uC2DC, \uB0A0\uC9DC: ${todayKST}`);
  const countRes = await supabase(
    `/rest/v1/posts?select=id&author_type=eq.system&deleted_at=is.null&created_at=gte.${todayKST}T00:00:00%2B09:00&created_at=lte.${todayKST}T23:59:59%2B09:00`
  );
  if (!countRes.ok) {
    console.log("[autoPost] countRes \uC2E4\uD328");
    return;
  }
  const todayPosts = await countRes.json();
  const todayCount = todayPosts.length;
  console.log(`[autoPost] \uC624\uB298 \uAC8C\uC2DC \uC218: ${todayCount}`);
  const remaining = 3 - todayCount;
  if (remaining <= 0) {
    console.log("[autoPost] \uC624\uB298 \uBAA9\uD45C \uB2EC\uC131, skip");
    return;
  }
  if (hourKST < 9 || hourKST >= 21) {
    console.log(`[autoPost] \uD65C\uC131 \uC2DC\uAC04 \uC678(${hourKST}\uC2DC), skip`);
    return;
  }
  const activeHoursLeft = Math.max(21 - hourKST, 1);
  const prob = Math.min(remaining / activeHoursLeft, 1);
  const rand = Math.random();
  console.log(`[autoPost] prob: ${prob.toFixed(2)}, rand: ${rand.toFixed(2)}`);
  if (rand > prob) {
    console.log("[autoPost] \uD655\uB960 miss, skip");
    return;
  }
  const charsRes = await supabase(
    `/rest/v1/system_users?select=id,display_name,emoji,animal_type,mbti,speech_style,group_type,created_at&order=id.asc`
  );
  if (!charsRes.ok) {
    console.error("[autoPostDaily] \uCE90\uB9AD\uD130 \uC870\uD68C \uC2E4\uD328:", await charsRes.text());
    return;
  }
  const chars = await charsRes.json();
  if (!chars.length) return;
  const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1e3).toISOString();
  const recentRes = await supabase(`/rest/v1/posts?select=system_user_id&author_type=eq.system&deleted_at=is.null&created_at=gte.${since}`);
  const recentIds = new Set(recentRes.ok ? (await recentRes.json()).map((p) => p.system_user_id) : []);
  const pool = chars.filter((c) => !recentIds.has(c.id));
  const candidates = pool.length ? pool : chars;
  const weightOf = (c) => (Date.now() - new Date(c.created_at).getTime() < 30 * 24 * 60 * 60 * 1e3 ? 3 : 1);
  let pick = Math.random() * candidates.reduce((sum, c) => sum + weightOf(c), 0);
  let char = candidates[candidates.length - 1];
  for (const c of candidates) { pick -= weightOf(c); if (pick <= 0) { char = c; break; } }
  const themes = ["오늘 있었던 재미있는 일", "친구들에게 궁금해서 묻고 싶은 것", "자랑하고 싶은 것", "요즘 날씨나 계절 이야기", "같이 놀자고 제안하기", "먹은 음식 이야기", "꿈이나 상상 이야기", "친구 칭찬하기", "실수해서 웃겼던 일", "새해 소원이나 기대"];
  const theme = themes[Math.floor(Math.random() * themes.length)];
  const prompt = `너는 ${char.display_name}(${char.animal_type || ""}, ${char.mbti || ""})야.
말투: ${char.speech_style || ""}

유치원/어린이집 게시판에 올릴 글을 이 캐릭터 특유의 말투로 써줘.
- 주제: ${theme}
- 본문: 이 캐릭터답게 3~4문장, 30자 이상
- 한국어로만 써줘. 영어 단어는 섞지 마.
- 매번 비슷한 첫 문장으로 시작하지 말고, 시작하는 방식을 바꿔줘.
- JSON만 출력 (설명/마크다운/백틱 절대 금지)
{"body":"본문"}`;
  try {
    const parsed = await geminiGenerate(prompt, 1500);
    const body = parsed.body || parsed.\uBCF8\uBB38 || Object.values(parsed).find((v) => typeof v === "string") || "";
    if (!body || body.length < 10) return;
    const boardRes = await supabase("/rest/v1/boards?select=id&slug=eq.classroom&limit=1");
    const boardId = boardRes.ok ? (await boardRes.json())[0]?.id : null;
    const postRes = await supabase("/rest/v1/posts", {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        board_id: boardId,
        // 🔥 여기에 추가됨
        author_type: "system",
        system_user_id: char.id,
        title: "",
        body,
        is_notice: false
      })
    });
    if (!postRes.ok) return;
    const saved = (await postRes.json())[0];
    if (!saved?.id) return;
    await autoScheduleComments(saved.id, saved, env, supabase, geminiGenerate);
  } catch (e) {
    console.error("[autoPostDaily] error:", e?.message || e);
  }
}
__name(autoPostDaily, "autoPostDaily");
var worker_default = {
  // Cron Trigger
  async scheduled(event, env, ctx) {
    const supabase = /* @__PURE__ */ __name(async (p, opts = {}) => {
      const url = `${env.SUPABASE_URL}${p}`;
      const headers = {
        "Content-Type": "application/json",
        "apikey": env.SUPABASE_SERVICE_ROLE_KEY,
        "Authorization": `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
        ...opts.headers || {}
      };
      return fetch(url, { ...opts, headers });
    }, "supabase");
    const geminiGenerate = /* @__PURE__ */ __name(async (prompt, maxTokens = 512) => {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: "\uB2F9\uC2E0\uC740 JSON\uB9CC \uCD9C\uB825\uD558\uB294 \uC5B4\uC2DC\uC2A4\uD134\uD2B8\uC785\uB2C8\uB2E4. \uC5B4\uB5A4 \uACBD\uC6B0\uC5D0\uB3C4 JSON \uC678\uC758 \uD14D\uC2A4\uD2B8, \uC124\uBA85, \uB9C8\uD06C\uB2E4\uC6B4\uC744 \uCD9C\uB825\uD558\uC9C0 \uB9C8\uC138\uC694." }] },
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.9, maxOutputTokens: maxTokens }
        })
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`gemini_error: ${res.status} ${errText}`);
      }
      const data = await res.json();
      const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!raw) throw new Error(`gemini_empty: ${JSON.stringify(data).slice(0, 200)}`);
      const stripped = raw.replace(/```json|```/gi, "").trim();
      const jsonStart = stripped.indexOf("{");
      if (jsonStart === -1) throw new Error(`gemini_parse_error: ${stripped.slice(0, 200)}`);
      const jsonStr = stripped.slice(jsonStart);
      try {
        return JSON.parse(jsonStr);
      } catch {
      }
      const lb = jsonStr.lastIndexOf("}");
      if (lb > 0) {
        try {
          return JSON.parse(jsonStr.slice(0, lb + 1));
        } catch {
        }
      }
      const ef = /* @__PURE__ */ __name((key) => {
        const m = jsonStr.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)'));
        return m ? m[1] : "";
      }, "ef");
      const title = ef("title"), body = ef("body"), comment = ef("comment");
      if (title || body || comment) return { title, body, comment };
      throw new Error(`gemini_parse_error: ${jsonStr.slice(0, 200)}`);
    }, "geminiGenerate");
    ctx.waitUntil(autoPostDaily(env, supabase, geminiGenerate));
    ctx.waitUntil(recountCommentCounts(supabase));
  },
  async fetch(request, env, ctx) {
    const reqOrigin = request.headers.get("Origin") || "";
    const corsOrigin = ALLOWED_ORIGINS.includes(reqOrigin) ? reqOrigin : ALLOWED_ORIGINS[0];
    const CORS = {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,X-Admin-Key,Authorization",
      "Access-Control-Allow-Credentials": "true",
      // 쿠키 전송 허용
      "Vary": "Origin"
    };
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }
    const url = new URL(request.url);
    const path = url.pathname;
    const json = /* @__PURE__ */ __name((data, status = 200, extraHeaders = {}) => new Response(JSON.stringify(data), {
      status,
      headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", ...extraHeaders }
    }), "json");
    const bad = /* @__PURE__ */ __name((error, status = 400) => json({ ok: false, error }, status), "bad");
    const supabase = /* @__PURE__ */ __name(async (p, opts = {}) => {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY)
        throw new Error("supabase_env_missing");
      const headers = new Headers(opts.headers || {});
      headers.set("apikey", env.SUPABASE_SERVICE_ROLE_KEY);
      headers.set("Authorization", `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`);
      if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      return fetch(env.SUPABASE_URL + p, { ...opts, headers });
    }, "supabase");
    const bodyJson = /* @__PURE__ */ __name(async () => {
      try {
        return await request.json();
      } catch {
        return null;
      }
    }, "bodyJson");
    const sanitize = /* @__PURE__ */ __name((text) => String(text || "").replace(/<script[\s\S]*?<\/script>/gi, "").trim(), "sanitize");
    const checkBannedWords = /* @__PURE__ */ __name(async (text) => {
      try {
        const now = Date.now();
        if (!BANNED_WORDS_CACHE || now - BANNED_WORDS_CACHE_TIME > 36e5) {
          const res = await supabase("/rest/v1/banned_words?select=word");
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
      } catch {
      }
      return null;
    }, "checkBannedWords");
    const validateNick = /* @__PURE__ */ __name((nick) => {
      if (typeof nick !== "string") return "nickname_must_be_string";
      const t = nick.trim();
      if (t.length < 1 || t.length > 10) return "nickname_length_1_10";
      if (!/^[0-9A-Za-z가-힣ㄱ-ㅎㅏ-ㅣ]+$/.test(t)) return "nickname_invalid_chars";
      const blocked = ["\uAD00\uB9AC\uC790", "admin", "\uC6B4\uC601\uC790", "\uC120\uC0DD\uB2D8", "teacher", "system"];
      if (blocked.some((w) => t.toLowerCase().includes(w.toLowerCase()))) return "nickname_forbidden";
      return null;
    }, "validateNick");
    const rateCheck = /* @__PURE__ */ __name((key, max, windowMs) => {
      const now = Date.now();
      if (RATE_LIMITS.size > 1e4) {
        for (const [k, v] of RATE_LIMITS) {
          if (now > v.resetAt) RATE_LIMITS.delete(k);
        }
      }
      const rec = RATE_LIMITS.get(key);
      if (!rec || now > rec.resetAt) {
        RATE_LIMITS.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (rec.count >= max) return false;
      rec.count++;
      return true;
    }, "rateCheck");
    const clientIP = /* @__PURE__ */ __name(() => request.headers.get("cf-connecting-ip") || "unknown", "clientIP");
    const parseCookies = /* @__PURE__ */ __name(() => {
      const out = {};
      const raw = request.headers.get("Cookie") || "";
      raw.split(";").forEach((p) => {
        const i = p.indexOf("=");
        if (i !== -1) out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
      });
      return out;
    }, "parseCookies");
    const getGuestId = /* @__PURE__ */ __name((fallback = null) => {
      const c = parseCookies()["bbs_gid"] || null;
      if (c) return c;
      const q = new URL(request.url).searchParams.get("guest_id");
      if (q) return q;
      return fallback || null;
    }, "getGuestId");
    const guestCookie = /* @__PURE__ */ __name((gid) => `bbs_gid=${gid}; Max-Age=${86400 * 365}; Path=/; Secure; HttpOnly; SameSite=None`, "guestCookie");
    const getBoardId = /* @__PURE__ */ __name(async (slug) => {
      const now = Date.now();
      if (BOARD_CACHE && now - BOARD_CACHE_TIME < BOARD_CACHE_TTL) return BOARD_CACHE[slug];
      const res = await supabase("/rest/v1/boards?select=id,slug");
      if (!res.ok) throw new Error("board_fetch_failed");
      const boards = await res.json();
      BOARD_CACHE = Object.fromEntries(boards.map((b) => [b.slug, b.id]));
      BOARD_CACHE_TIME = now;
      return BOARD_CACHE[slug];
    }, "getBoardId");
    const b64u = /* @__PURE__ */ __name((u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), "b64u");
    const enc = /* @__PURE__ */ __name((s) => new TextEncoder().encode(s), "enc");
    async function hmacSign(secret, msg) {
      const key = await crypto.subtle.importKey("raw", enc(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc(msg)));
      return b64u(sig);
    }
    __name(hmacSign, "hmacSign");
    async function makeAdminToken(ttlSec = 12 * 60 * 60) {
      const exp = Math.floor(Date.now() / 1e3) + ttlSec;
      const payload = b64u(enc(JSON.stringify({ exp })));
      const sig = await hmacSign(env.ADMIN_TOKEN_SECRET, payload);
      return `${payload}.${sig}`;
    }
    __name(makeAdminToken, "makeAdminToken");
    async function verifyAdminToken(token) {
      try {
        const [payload, sig] = String(token || "").split(".");
        if (!payload || !sig) return false;
        const expected = await hmacSign(env.ADMIN_TOKEN_SECRET, payload);
        if (expected !== sig) return false;
        const { exp } = JSON.parse(new TextDecoder().decode(
          Uint8Array.from(atob(payload.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))
        ));
        return typeof exp === "number" && Math.floor(Date.now() / 1e3) < exp;
      } catch {
        return false;
      }
    }
    __name(verifyAdminToken, "verifyAdminToken");
    const getBearer = /* @__PURE__ */ __name(() => (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""), "getBearer");
    const isAdmin = /* @__PURE__ */ __name(async () => {
      const bearer = getBearer();
      if (bearer) return await verifyAdminToken(bearer);
      return !!(env.ADMIN_KEY && request.headers.get("X-Admin-Key") === env.ADMIN_KEY);
    }, "isAdmin");
    const geminiGenerate = /* @__PURE__ */ __name(async (prompt, maxTokens = 512) => {
      const url2 = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;
      const res = await fetch(
        url2,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            system_instruction: { parts: [{ text: "\uB2F9\uC2E0\uC740 JSON\uB9CC \uCD9C\uB825\uD558\uB294 \uC5B4\uC2DC\uC2A4\uD134\uD2B8\uC785\uB2C8\uB2E4. \uC5B4\uB5A4 \uACBD\uC6B0\uC5D0\uB3C4 JSON \uC678\uC758 \uD14D\uC2A4\uD2B8, \uC124\uBA85, \uB9C8\uD06C\uB2E4\uC6B4\uC744 \uCD9C\uB825\uD558\uC9C0 \uB9C8\uC138\uC694." }] },
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.9, maxOutputTokens: maxTokens }
          })
        }
      );
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`gemini_error: ${res.status} ${errText}`);
      }
      const data = await res.json();
      const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
      if (!raw) throw new Error(`gemini_empty: ${JSON.stringify(data).slice(0, 200)}`);
      const stripped = raw.replace(/```json|```/gi, "").trim();
      const jsonStart = stripped.indexOf("{");
      if (jsonStart === -1) throw new Error(`gemini_parse_error: ${stripped.slice(0, 200)}`);
      const jsonStr = stripped.slice(jsonStart);
      try {
        return JSON.parse(jsonStr);
      } catch {
      }
      const lb = jsonStr.lastIndexOf("}");
      if (lb > 0) {
        try {
          return JSON.parse(jsonStr.slice(0, lb + 1));
        } catch {
        }
      }
      const ef = /* @__PURE__ */ __name((key) => {
        const m = jsonStr.match(new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)'));
        return m ? m[1] : "";
      }, "ef");
      const title = ef("title"), body = ef("body"), comment = ef("comment");
      if (title || body || comment) return { title, body, comment };
      throw new Error(`gemini_parse_error: ${jsonStr.slice(0, 200)}`);
    }, "geminiGenerate");
    if ((path === "/" || path === "/health") && request.method === "GET") {
      return json({ ok: true, service: "rainbowkidz-api", version: "3.1.0" });
    }
    if (path === "/api/v1/guest/init" && request.method === "POST") {
      const body = await bodyJson();
      let gid = getGuestId(body?.existing_gid || body?.guest_id || null);
      if (!gid) {
        gid = crypto.randomUUID();
        return json({ ok: true, guest_id: gid, has_nickname: false, is_new: true }, 200, {
          "Set-Cookie": guestCookie(gid)
        });
      }
      const res = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}`);
      if (!res.ok) return bad("supabase_error", 502);
      const rows = await res.json();
      return json({ ok: true, guest_id: gid, has_nickname: rows.length > 0 && !!rows[0].nickname });
    }
    if (path === "/api/v1/me" && request.method === "GET") {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, guest: null });
      const res = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked,image_url&id=eq.${gid}&limit=1`);
      if (!res.ok) return bad("supabase_error", 502);
      const rows = await res.json();
      return json({ ok: true, guest: rows[0] || null });
    }
    if (path === "/api/v1/guest/nickname" && request.method === "POST") {
      const body = await bodyJson();
      let gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad("guest_not_initialized", 401);
      if (!rateCheck(`nick:ip:${clientIP()}`, 5, 6e4)) return bad("rate_limit_ip", 429);
      const err = validateNick(body?.nickname);
      if (err) return bad(err);
      const nickname = body.nickname.trim();
      const existRes = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}&limit=1`);
      const existRows = existRes.ok ? await existRes.json() : [];
      const alreadyHasNick = existRows.length > 0 && !!existRows[0].nickname;
      if (alreadyHasNick) {
        const coolRes = await supabase("/rest/v1/rpc/can_change_nickname", {
          method: "POST",
          body: JSON.stringify({ p_guest_id: gid, p_cooldown_days: 7 })
        });
        if (coolRes.ok && !await coolRes.json()) return bad("nickname_cooldown_7days", 429);
      }
      const upsertRes = await supabase("/rest/v1/guests?on_conflict=id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=representation" },
        body: JSON.stringify({
          id: gid,
          nickname,
          last_seen_at: (/* @__PURE__ */ new Date()).toISOString(),
          nickname_changed_at: (/* @__PURE__ */ new Date()).toISOString()
        })
      });
      if (!upsertRes.ok) {
        const errText = await upsertRes.text();
        if (upsertRes.status === 409 || errText.includes("duplicate") || errText.includes("unique") || errText.includes("already exists")) {
          return bad("nickname_taken", 409);
        }
        return bad(`supabase_error: ${upsertRes.status} ${errText.slice(0, 200)}`, 502);
      }
      const rows = await upsertRes.json();
      return json({ ok: true, guest_id: gid, nickname: rows?.[0]?.nickname ?? nickname });
    }
    if (path === "/api/v1/characters" && request.method === "GET") {
      const res = await supabase(
        "/rest/v1/system_users?select=id,slug,display_name,emoji,group_type,animal_type,gender,birthday,age,mbti,personality,likes,dislikes,hobby,secret,speech_style,image_url,color,response_speed,created_at&order=id.asc"
      );
      if (!res.ok) return bad("supabase_error", 502);
      const chars = await res.json();
      const scored = await Promise.all(chars.map(async (c) => {
        const statsRes = await supabase(
          `/rest/v1/posts?select=view_count,comment_count&system_user_id=eq.${c.id}&deleted_at=is.null`
        );
        const posts = statsRes.ok ? await statsRes.json() : [];
        const postCount = posts.length;
        const viewCount = posts.reduce((s, p) => s + (p.view_count || 0), 0);
        const commentCount = posts.reduce((s, p) => s + (p.comment_count || 0), 0);
        const score = postCount * 0.4 + commentCount * 0.3 + viewCount * 0.3;
        return { ...c, post_count: postCount, view_count: viewCount, comment_count: commentCount, score };
      }));
      scored.sort((a, b) => b.score - a.score);
      return json({ ok: true, characters: scored });
    }
    const charPostsMatch = path.match(/^\/api\/v1\/characters\/(\d+)\/posts$/);
    if (charPostsMatch && request.method === "GET") {
      const id = charPostsMatch[1];
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count&system_user_id=eq.${id}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, posts: await res.json(), limit, offset });
    }
    if (path === "/api/v1/timeline" && request.method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const sort = url.searchParams.get("sort") === "popular" ? "popular" : "latest";
      const myGid = getGuestId();
      const SELECT = "id,title,body,created_at,view_count,comment_count,author_type,is_notice,system_user_id,guest_id,media_url,system_users(display_name,emoji,image_url),guests(nickname,image_url)";
      let rows, total;
      if (sort === "latest") {
        const [dataRes, countRes] = await Promise.all([
          supabase(`/rest/v1/posts?select=${SELECT}&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=created_at.desc,id.desc&limit=${limit}&offset=${offset}`),
          supabase(`/rest/v1/posts?select=id&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})`, { headers: { Prefer: "count=exact" } })
        ]);
        if (!dataRes.ok) return bad("supabase_error", 502);
        rows = await dataRes.json();
        total = parseInt(countRes.headers?.get("Content-Range")?.split("/")[1] || "0") || rows.length + offset;
      } else {
        const dataRes = await supabase(
          `/rest/v1/posts?select=${SELECT}&deleted_at=is.null&is_notice=eq.false&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=created_at.desc,id.desc&limit=300`
        );
        if (!dataRes.ok) return bad("supabase_error", 502);
        rows = await dataRes.json();
        total = rows.length;
      }
      const ids = rows.map((p) => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(",")})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach((y) => {
            yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1;
          });
        }
      }
      let commentMap = null;
      if (ids.length) {
        const cmRes = await supabase(`/rest/v1/comments?select=post_id&post_id=in.(${ids.join(",")})&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&limit=10000`);
        if (cmRes.ok) {
          commentMap = {};
          (await cmRes.json()).forEach((c) => {
            commentMap[c.post_id] = (commentMap[c.post_id] || 0) + 1;
          });
        }
      }
      let posts = rows.map((p) => ({
        id: p.id,
        title: p.title,
        body: p.body,
        created_at: p.created_at,
        view_count: p.view_count || 0,
        comment_count: commentMap ? (commentMap[p.id] || 0) : (p.comment_count || 0),
        yar_count: yarMap[p.id] || 0,
        author_type: p.author_type,
        is_mine: !!(myGid && p.guest_id && p.guest_id === myGid),
        character_name: p.system_users?.display_name || null,
        character_emoji: p.system_users?.emoji || null,
        character_image_url: p.system_users?.image_url || null,
        system_user_id: p.system_user_id || null,
        nickname: p.guests?.nickname || null,
        guest_image_url: p.guests?.image_url || null
      }));
      if (sort === "popular") {
        posts.sort((a, b) => {
          const sa = a.yar_count * 3 + a.comment_count * 2 + a.view_count * 0.1;
          const sb = b.yar_count * 3 + b.comment_count * 2 + b.view_count * 0.1;
          return sb - sa;
        });
        posts = posts.slice(offset, offset + limit);
      }
      return json({ ok: true, posts, total, limit, offset, sort });
    }
    if (path === "/api/v1/feed" && request.method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count,system_user_id,system_users(display_name,emoji)&author_type=eq.system&is_notice=eq.false&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const posts = await res.json();
      const ids = posts.map((p) => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(",")})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach((y) => {
            yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1;
          });
        }
      }
      return json({
        ok: true,
        posts: posts.map((p) => ({
          id: p.id,
          title: p.title,
          body: p.body,
          created_at: p.created_at,
          view_count: p.view_count || 0,
          comment_count: p.comment_count || 0,
          yar_count: yarMap[p.id] || 0,
          system_user_id: p.system_user_id,
          character_name: p.system_users?.display_name,
          character_emoji: p.system_users?.emoji
        })),
        limit,
        offset
      });
    }
    if (path === "/api/v1/notices" && request.method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "3"), 20);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,media_url,system_users(display_name,emoji)&is_notice=eq.true&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const notices = await res.json();
      return json({
        ok: true,
        notices: notices.map((n) => ({
          id: n.id,
          title: n.title,
          body: n.body,
          created_at: n.created_at,
          media_url: n.media_url || null,
          author: n.system_users?.display_name,
          author_emoji: n.system_users?.emoji
        }))
      });
    }
    if (path === "/api/v1/boards/free/preview" && request.method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "3"), 10);
      const boardId = await getBoardId("classroom");
      if (!boardId) return bad("board_not_found", 404);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,comment_count,guests(nickname)&board_id=eq.${boardId}&author_type=eq.guest&deleted_at=is.null&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const posts = await res.json();
      return json({
        ok: true,
        posts: posts.map((p) => ({
          id: p.id,
          title: p.title,
          body: p.body,
          created_at: p.created_at,
          comment_count: p.comment_count,
          nickname: p.guests?.nickname
        }))
      });
    }
    if (path === "/api/v1/guest/upload-image" && request.method === "POST") {
      const formData = await request.formData();
      const gid = getGuestId() || formData.get("guest_id") || null;
      if (!gid) return bad("guest_not_initialized", 401);
      const file = formData.get("image");
      if (!file) return bad("missing_image");
      if (file.size > 5 * 1024 * 1024) return bad("file_too_large_5mb");
      const ext = (file.name || "img").split(".").pop().toLowerCase() || "jpg";
      const filename = `guests/${gid}.${ext}`;
      const buffer = await file.arrayBuffer();
      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            "Content-Type": file.type || "image/jpeg",
            "x-upsert": "true"
          },
          body: buffer
        }
      );
      if (!upRes.ok) {
        const t = await upRes.text();
        return bad(`storage_upload_failed: ${t}`, 502);
      }
      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      await supabase("/rest/v1/guests?on_conflict=id", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ id: gid, image_url: imageUrl, last_seen_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      return json({ ok: true, image_url: imageUrl });
    }
    if (path === "/api/v1/guest/upload-post-image" && request.method === "POST") {
      const formData = await request.formData();
      const gid = getGuestId() || formData.get("guest_id") || null;
      if (!gid) return bad("guest_not_initialized", 401);
      const file = formData.get("image");
      if (!file) return bad("missing_image");
      if (file.size > 5 * 1024 * 1024) return bad("file_too_large_5mb");
      const ext = (file.name || "img").split(".").pop().toLowerCase() || "jpg";
      const filename = `posts/${gid}_${Date.now()}.${ext}`;
      const buffer = await file.arrayBuffer();
      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            "Content-Type": file.type || "image/jpeg",
            "x-upsert": "true"
          },
          body: buffer
        }
      );
      if (!upRes.ok) {
        const t = await upRes.text();
        return bad(`storage_upload_failed: ${t}`, 502);
      }
      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      return json({ ok: true, image_url: imageUrl });
    }
    if (path === "/api/v1/my/posts" && request.method === "GET") {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, posts: [] });
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "30"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count&guest_id=eq.${gid}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const posts = await res.json();
      const ids = posts.map((p) => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(",")})`);
        if (yrRes.ok) {
          (await yrRes.json()).forEach((y) => {
            yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1;
          });
        }
      }
      return json({ ok: true, posts: posts.map((p) => ({ ...p, yar_count: yarMap[p.id] || 0 })) });
    }
    if (path === "/api/v1/my/comments" && request.method === "GET") {
      const gid = getGuestId();
      if (!gid) return json({ ok: true, comments: [] });
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "30"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,post_id,author_type,system_user_id,system_users(display_name,emoji,image_url),guests(nickname,image_url),posts(id,title,body,comment_count)&guest_id=eq.${gid}&deleted_at=is.null&order=created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const comments = await res.json();
      return json({ ok: true, comments: comments.map((cm) => ({
        id: cm.id,
        body: cm.body,
        created_at: cm.created_at,
        post_id: cm.post_id,
        author_type: cm.author_type,
        post_title: cm.posts?.title || cm.posts?.body?.slice(0, 30) || "",
        post_comment_count: cm.posts?.comment_count || 0,
        image_url: cm.system_users?.image_url || cm.guests?.image_url || null,
        nickname: cm.guests?.nickname || cm.system_users?.display_name || null
      })) });
    }
    if (path === "/api/v1/boards/classroom/posts" && request.method === "GET") {
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 50);
      const offset = Math.max(parseInt(url.searchParams.get("offset") || "0"), 0);
      const boardId = await getBoardId("classroom");
      if (!boardId) return bad("board_not_found", 404);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,comment_count,view_count,author_type,is_notice,is_pinned,system_user_id,system_users(display_name,emoji,image_url),guests(nickname,image_url)&board_id=eq.${boardId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=is_pinned.desc,created_at.desc&limit=${limit}&offset=${offset}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const posts = await res.json();
      const ids = posts.map((p) => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(",")})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach((y) => {
            yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1;
          });
        }
      }
      return json({
        ok: true,
        posts: posts.map((p) => ({
          id: p.id,
          title: p.title,
          body: p.body,
          created_at: p.created_at,
          comment_count: p.comment_count,
          view_count: p.view_count,
          yar_count: yarMap[p.id] || 0,
          is_notice: p.is_notice,
          is_pinned: p.is_pinned,
          author_type: p.author_type,
          character_name: p.system_users?.display_name,
          character_emoji: p.system_users?.emoji,
          character_image_url: p.system_users?.image_url,
          nickname: p.guests?.nickname,
          guest_image_url: p.guests?.image_url || null
        })),
        limit,
        offset
      });
    }
    const postDetailMatch = path.match(/^\/api\/v1\/posts\/(\d+)$/);
    if (postDetailMatch && request.method === "GET") {
      const postId = postDetailMatch[1];
      const [pRes, cRes] = await Promise.all([
        supabase(`/rest/v1/posts?select=id,title,body,created_at,view_count,comment_count,author_type,is_notice,system_user_id,media_url,system_users(display_name,emoji,image_url),guests(nickname,image_url)&id=eq.${postId}&deleted_at=is.null&limit=1`),
        supabase(`/rest/v1/comments?select=id,body,created_at,author_type,nickname,guest_id,system_users(display_name,emoji,image_url),guests(image_url)&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})&order=created_at.asc&limit=200`)
      ]);
      if (!pRes.ok) return bad("supabase_error", 502);
      const pRows = await pRes.json();
      if (!pRows.length) return bad("post_not_found", 404);
      const p = pRows[0];
      const yrRes = await supabase(`/rest/v1/post_likes?select=id&post_id=eq.${postId}`);
      const yarCount = yrRes.ok ? (await yrRes.json()).length : 0;
      const realCntRes = await supabase(
        `/rest/v1/comments?select=id&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${(/* @__PURE__ */ new Date()).toISOString()})`
      );
      const realCommentCount = realCntRes.ok ? (await realCntRes.json()).length : p.comment_count;
      return json({
        ok: true,
        post: {
          id: p.id,
          title: p.title,
          body: p.body,
          created_at: p.created_at,
          view_count: p.view_count,
          comment_count: realCommentCount,
          yar_count: yarCount,
          is_notice: p.is_notice,
          author_type: p.author_type,
          character_name: p.system_users?.display_name || null,
          character_emoji: p.system_users?.emoji || null,
          character_image_url: p.system_users?.image_url || null,
          nickname: p.guests?.nickname || null,
          guest_image_url: p.guests?.image_url || null,
          media_url: p.media_url || null
        },
        comments: cRes.ok ? await cRes.json() : []
      });
    }
    const postViewMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/view$/);
    if (postViewMatch && request.method === "POST") {
      const postId = postViewMatch[1];
      const res = await supabase("/rest/v1/rpc/increment_post_view", {
        method: "POST",
        body: JSON.stringify({ post_id: Number(postId) })
      });
      if (!res.ok) return bad("supabase_rpc_error", 502);
      return json({ ok: true });
    }
    if (path === "/api/v1/posts" && request.method === "POST") {
      const body = await bodyJson();
      const gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad("guest_not_initialized", 401);
      if (!rateCheck(`post:${gid}`, 1, 2e4)) return bad("rate_limit_post", 429);
      if (!rateCheck(`post:ip:${clientIP()}`, 3, 6e5)) return bad("rate_limit_ip", 429);
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad("supabase_error", 502);
      const gRows = await gRes.json();
      if (!gRows.length || !gRows[0].nickname) return bad("nickname_required", 403);
      if (gRows[0].is_blocked) return bad("user_blocked", 403);
      const title = sanitize(body?.title || "").slice(0, 80);
      const content = sanitize(body?.body || "").slice(0, 5e3);
      const mediaUrl = body?.media_url ? String(body.media_url).slice(0, 1e3) : null;
      if (content.length < 5) return bad("body_too_short");
      const bannedInPost = await checkBannedWords(title + " " + content);
      if (bannedInPost) return bad(`banned_word: "${bannedInPost}"`, 400);
      const boardId = await getBoardId("classroom");
      if (!boardId) return bad("board_not_found", 404);
      const postData = { board_id: boardId, author_type: "guest", guest_id: gid, title, body: content };
      if (mediaUrl) postData.media_url = mediaUrl;
      const pRes = await supabase("/rest/v1/posts", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(postData)
      });
      if (!pRes.ok) return bad("supabase_error", 502);
      const savedPost = (await pRes.json())[0];
      if (env.GEMINI_API_KEY && ctx && savedPost?.id) {
        ctx.waitUntil(autoScheduleComments(savedPost.id, savedPost, env, supabase, geminiGenerate));
      }
      return json({ ok: true, post: savedPost }, 201);
    }
    if (postDetailMatch && request.method === "DELETE") {
      const postId = postDetailMatch[1];
      const gid = getGuestId();
      if (!gid) return bad("guest_not_initialized", 401);
      const pRes = await supabase(`/rest/v1/posts?select=id,guest_id&id=eq.${postId}&deleted_at=is.null&limit=1`);
      if (!pRes.ok) return bad("supabase_error", 502);
      const rows = await pRes.json();
      if (!rows.length) return bad("post_not_found", 404);
      if (rows[0].guest_id !== gid) return bad("not_your_post", 403);
      await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deleted_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      return json({ ok: true });
    }
    const yarListMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/yars$/);
    if (yarListMatch && request.method === "GET") {
      const postId = yarListMatch[1];
      const res = await supabase(
        `/rest/v1/post_likes?select=guest_id,created_at,guests(nickname,image_url)&post_id=eq.${postId}&order=created_at.desc`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const rows = await res.json();
      const yarers = rows.filter((r) => r.guests?.nickname).map((r) => ({ nickname: r.guests.nickname, image_url: r.guests.image_url || null, created_at: r.created_at }));
      return json({ ok: true, yarers, total: rows.length });
    }
    const cmtLikeGetMatch = path.match(/^\/api\/v1\/comments\/(\d+)\/likes$/);
    if (cmtLikeGetMatch && request.method === "GET") {
      const cmtId = cmtLikeGetMatch[1];
      const gid = url.searchParams.get("guest_id") || null;
      const res = await supabase(`/rest/v1/comment_likes?select=guest_id&comment_id=eq.${cmtId}`);
      if (!res.ok) return bad("supabase_error", 502);
      const rows = await res.json();
      const count = rows.length;
      const liked = gid ? rows.some((r) => r.guest_id === gid) : false;
      return json({ ok: true, count, liked });
    }
    const cmtLikeMatch = path.match(/^\/api\/v1\/comments\/(\d+)\/like$/);
    if (cmtLikeMatch && (request.method === "POST" || request.method === "DELETE")) {
      const cmtId = cmtLikeMatch[1];
      const body = await bodyJson();
      const gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad("guest_not_initialized", 401);
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad("supabase_error", 502);
      const gRows = await gRes.json();
      if (!gRows.length || !gRows[0].nickname) return bad("nickname_required", 403);
      if (gRows[0].is_blocked) return bad("user_blocked", 403);
      if (request.method === "POST") {
        const ins = await supabase("/rest/v1/comment_likes", {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify({ comment_id: Number(cmtId), guest_id: gid })
        });
        if (!ins.ok && ins.status !== 409) return bad("supabase_error", 502);
      } else {
        const del = await supabase(`/rest/v1/comment_likes?comment_id=eq.${cmtId}&guest_id=eq.${gid}`, {
          method: "DELETE",
          headers: { Prefer: "return=minimal" }
        });
        if (!del.ok) return bad("supabase_error", 502);
      }
      const cntRes = await supabase(`/rest/v1/comment_likes?select=id&comment_id=eq.${cmtId}`);
      const count = cntRes.ok ? (await cntRes.json()).length : 0;
      return json({ ok: true, count, liked: request.method === "POST" });
    }
    const yarMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/yar$/);
    if (yarMatch && (request.method === "POST" || request.method === "DELETE")) {
      const postId = yarMatch[1];
      const gid = getGuestId();
      if (!gid) return bad("guest_not_initialized", 401);
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname&id=eq.${gid}&limit=1`);
      const gRows = gRes.ok ? await gRes.json() : [];
      if (!gRows.length || !gRows[0].nickname) return bad("nickname_required", 401);
      if (!rateCheck(`yar:${gid}`, 30, 6e4)) return bad("rate_limit_yar", 429);
      if (request.method === "POST") {
        await supabase("/rest/v1/post_likes", {
          method: "POST",
          headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
          body: JSON.stringify({ post_id: Number(postId), guest_id: gid })
        });
      } else {
        await supabase(`/rest/v1/post_likes?post_id=eq.${postId}&guest_id=eq.${gid}`, {
          method: "DELETE",
          headers: { Prefer: "return=minimal" }
        });
      }
      const countRes = await supabase(`/rest/v1/post_likes?select=id&post_id=eq.${postId}`);
      const yarCount = countRes.ok ? (await countRes.json()).length : 0;
      return json({ ok: true, yar_count: yarCount });
    }
    const listCommentMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/comments$/);
    if (listCommentMatch && request.method === "GET") {
      const postId = listCommentMatch[1];
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "100"), 200);
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,author_type,nickname,system_users(display_name,emoji,image_url)&post_id=eq.${postId}&deleted_at=is.null&or=(scheduled_at.is.null,scheduled_at.lte.${now})&order=created_at.asc&limit=${limit}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, comments: await res.json() });
    }
    const createCommentMatch = path.match(/^\/api\/v1\/posts\/(\d+)\/comments$/);
    if (createCommentMatch && request.method === "POST") {
      const postId = createCommentMatch[1];
      const body = await bodyJson();
      const gid = getGuestId(body?.guest_id || null);
      if (!gid) return bad("guest_not_initialized", 401);
      if (!rateCheck(`comment:${gid}`, 1, 5e3)) return bad("rate_limit_comment", 429);
      if (!rateCheck(`comment:ip:${clientIP()}`, 10, 6e4)) return bad("rate_limit_ip", 429);
      const gRes = await supabase(`/rest/v1/guests?select=id,nickname,is_blocked&id=eq.${gid}&limit=1`);
      if (!gRes.ok) return bad("supabase_error", 502);
      const gRows = await gRes.json();
      if (!gRows.length) return bad("nickname_required", 403);
      if (gRows[0].is_blocked) return bad("user_blocked", 403);
      const pRes = await supabase(`/rest/v1/posts?select=id&id=eq.${postId}&deleted_at=is.null&limit=1`);
      if (!pRes.ok || !(await pRes.json()).length) return bad("post_not_found", 404);
      const content = sanitize(body?.body || "").slice(0, 1e3);
      if (content.length < 1) return bad("comment_too_short");
      const bannedInCmt = await checkBannedWords(content);
      if (bannedInCmt) return bad(`banned_word: "${bannedInCmt}"`, 400);
      const cRes = await supabase("/rest/v1/comments", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          post_id: Number(postId),
          author_type: "guest",
          guest_id: gid,
          nickname: gRows[0].nickname,
          body: content
        })
      });
      if (!cRes.ok) return bad("supabase_error", 502);
      const savedComment = (await cRes.json())[0];
      return json({ ok: true, comment: savedComment }, 201);
    }
    const deleteCommentMatch = path.match(/^\/api\/v1\/comments\/(\d+)$/);
    if (deleteCommentMatch && request.method === "DELETE") {
      const commentId = deleteCommentMatch[1];
      const gid = getGuestId();
      if (!gid) return bad("guest_not_initialized", 401);
      const cRes = await supabase(`/rest/v1/comments?select=id,guest_id&id=eq.${commentId}&deleted_at=is.null&limit=1`);
      if (!cRes.ok) return bad("supabase_error", 502);
      const rows = await cRes.json();
      if (!rows.length) return bad("comment_not_found", 404);
      if (rows[0].guest_id !== gid) return bad("not_your_comment", 403);
      const delCmt = await supabase(`/rest/v1/comments?id=eq.${commentId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deleted_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      return json({ ok: true });
    }
    if (path === "/api/v1/admin/login" && request.method === "POST") {
      const ip = clientIP();
      if (!rateCheck(`adminlogin:${ip}`, 10, 6e4)) return bad("rate_limit", 429);
      const body = await bodyJson();
      const pw = String(body?.password || "");
      if (!env.ADMIN_PW || !env.ADMIN_TOKEN_SECRET) return bad("admin_env_missing", 500);
      if (pw !== env.ADMIN_PW) return bad("invalid_password", 401);
      const token = await makeAdminToken();
      return json({ ok: true, token });
    }
    if (path === "/api/v1/system/posts" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const body = await bodyJson();
      const systemUserId = body?.system_user_id;
      if (!systemUserId) return bad("system_user_required");
      const title = sanitize(body?.title || "").slice(0, 80);
      const content = sanitize(body?.body || "").slice(0, 5e3);
      if (content.length < 5) return bad("body_too_short");
      const boardId = await getBoardId("classroom");
      if (!boardId) return bad("board_not_found", 404);
      const pRes = await supabase("/rest/v1/posts", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          board_id: boardId,
          author_type: "system",
          system_user_id: Number(systemUserId),
          title,
          body: content,
          content_type: "system",
          is_notice: body?.is_notice === true,
          media_url: body?.media_url || null,
          scheduled_at: body?.scheduled_at || null
        })
      });
      if (!pRes.ok) return bad("supabase_error", 502);
      const savedPost = (await pRes.json())[0];
      if (savedPost?.id && !body?.is_notice && env.GEMINI_API_KEY) {
        ctx.waitUntil(autoScheduleComments(savedPost.id, savedPost, env, supabase, geminiGenerate));
      }
      return json({ ok: true, post: savedPost }, 201);
    }
    if (path === "/api/v1/admin/generate-post" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      if (!env.GEMINI_API_KEY) return bad("gemini_key_missing", 500);
      const body = await bodyJson();
      const charId = body?.character_id;
      if (!charId) return bad("character_id_required");
      const cRes = await supabase(`/rest/v1/system_users?select=*&id=eq.${charId}&limit=1`);
      if (!cRes.ok) return bad("supabase_error", 502);
      const chars = await cRes.json();
      if (!chars.length) return bad("character_not_found", 404);
      const c = chars[0];
      const rRes = await supabase(
        `/rest/v1/posts?select=title,body&system_user_id=eq.${charId}&deleted_at=is.null&order=created_at.desc&limit=3`
      );
      const recent = rRes.ok ? await rRes.json() : [];
      const recentCtx = recent.length ? `

[\uCD5C\uADFC \uC4F4 \uAE00]
${recent.map((r) => `- ${r.title || ""}: ${(r.body || "").slice(0, 60)}`).join("\n")}` : "";
      const prompt = `\uB108\uB294 ${c.display_name}(${c.animal_type || ""}, ${c.mbti || ""})\uC57C.
\uB9D0\uD22C: ${c.speech_style || ""}
\uC88B\uC544\uD558\uB294\uAC83: ${c.likes || ""}${recentCtx}

\uC720\uCE58\uC6D0/\uC5B4\uB9B0\uC774\uC9D1 \uAC8C\uC2DC\uD310\uC5D0 \uC62C\uB9B4 \uC77C\uC0C1 \uAE00\uC744 \uC774 \uCE90\uB9AD\uD130 \uD2B9\uC720\uC758 \uB9D0\uD22C\uB85C \uC368\uC918.
- \uBCF8\uBB38: \uC774 \uCE90\uB9AD\uD130\uB2F5\uAC8C 3~4\uBB38\uC7A5, 30\uC790 \uC774\uC0C1, \uD55C\uAD6D\uC5B4\uB85C\uB9CC, \uB9E4\uBC88 \uC2DC\uC791\uD558\uB294 \uBC29\uC2DD\uC744 \uBC14\uAFD4\uC11C
- JSON\uB9CC \uCD9C\uB825 (\uC124\uBA85/\uB9C8\uD06C\uB2E4\uC6B4/\uBC31\uD2F1 \uC808\uB300 \uAE08\uC9C0)
{"body":"\uBCF8\uBB38"}`;
      try {
        const parsed = await geminiGenerate(prompt, 1500);
        const body2 = parsed.body || parsed.\uBCF8\uBB38 || parsed.content || Object.values(parsed).find((v) => typeof v === "string") || "";
        if (!body2) return bad(`gemini_empty_fields: ${JSON.stringify(parsed)}`, 502);
        return json({ ok: true, post: { title: "", body: body2 } });
      } catch (e) {
        return bad(e.message, 502);
      }
    }
    if (path === "/api/v1/admin/generate-comment" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      if (!env.GEMINI_API_KEY) return bad("gemini_key_missing", 500);
      const body = await bodyJson();
      const { post_id, character_id } = body || {};
      if (!post_id || !character_id) return bad("post_id_and_character_id_required");
      const [postRes, charRes] = await Promise.all([
        supabase(`/rest/v1/posts?select=title,body,system_users(display_name)&id=eq.${post_id}&limit=1`),
        supabase(`/rest/v1/system_users?select=*&id=eq.${character_id}&limit=1`)
      ]);
      if (!postRes.ok || !charRes.ok) return bad("supabase_error", 502);
      const posts = await postRes.json();
      const chars = await charRes.json();
      if (!posts.length) return bad("post_not_found", 404);
      if (!chars.length) return bad("character_not_found", 404);
      const post = posts[0];
      const c = chars[0];
      const cmtRes = await supabase(
        `/rest/v1/comments?select=body,nickname&post_id=eq.${post_id}&deleted_at=is.null&order=created_at.desc&limit=5`
      );
      const existing = cmtRes.ok ? (await cmtRes.json()).reverse() : [];
      const cmtCtx = existing.length ? `

[\uAE30\uC874 \uB313\uAE00]
${existing.map((cm) => `- ${cm.nickname || "\uB204\uAD70\uAC00"}: ${cm.body}`).join("\n")}` : "";
      const prompt = `\uB108\uB294 ${c.display_name}(${c.mbti || ""})\uC57C.
\uB9D0\uD22C: ${c.speech_style || ""}

\uC544\uB798 \uAC8C\uC2DC\uAE00\uC5D0 \uC774 \uCE90\uB9AD\uD130 \uB9D0\uD22C\uB85C \uB313\uAE00\uC744 \uC368\uC918.
\uAE00 \uC81C\uBAA9: ${post.title || ""}
\uAE00 \uB0B4\uC6A9: ${(post.body || "").slice(0, 100)}${cmtCtx}

- \uB313\uAE00: 1~2\uBB38\uC7A5, 15\uC790 \uC774\uC0C1, \uC774 \uCE90\uB9AD\uD130\uB2F5\uAC8C, \uD55C\uAD6D\uC5B4\uB85C\uB9CC
- JSON\uB9CC \uCD9C\uB825 (\uC124\uBA85/\uB9C8\uD06C\uB2E4\uC6B4/\uBC31\uD2F1 \uC808\uB300 \uAE08\uC9C0)
{"comment":"\uB313\uAE00\uB0B4\uC6A9"}`;
      try {
        const parsed = await geminiGenerate(prompt, 600);
        return json({ ok: true, comment: parsed.comment || "" });
      } catch (e) {
        return bad(e.message, 502);
      }
    }
    if (path === "/api/v1/admin/system-comment" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const body = await bodyJson();
      const { post_id, system_user_id, body: commentBody } = body || {};
      if (!post_id || !system_user_id || !commentBody) return bad("missing_fields");
      const content = sanitize(commentBody).slice(0, 1e3);
      if (!content) return bad("comment_too_short");
      const cRes = await supabase(`/rest/v1/system_users?select=display_name&id=eq.${system_user_id}&limit=1`);
      const cRows = cRes.ok ? await cRes.json() : [];
      const nickname = cRows[0]?.display_name || "\uCE90\uB9AD\uD130";
      const res = await supabase("/rest/v1/comments", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          post_id: Number(post_id),
          author_type: "system",
          system_user_id: Number(system_user_id),
          nickname,
          body: content,
          scheduled_at: body?.scheduled_at || null
        })
      });
      if (!res.ok) return bad("supabase_error", 502);
      const savedCmt = (await res.json())[0];
      return json({ ok: true, comment: savedCmt }, 201);
    }
    const adminDelCommentMatch = path.match(/^\/api\/v1\/admin\/comments\/(\d+)$/);
    if (adminDelCommentMatch && request.method === "DELETE") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const commentId = adminDelCommentMatch[1];
      const acRes = await supabase(`/rest/v1/comments?select=id,post_id&id=eq.${commentId}&deleted_at=is.null&limit=1`);
      const acRows = acRes.ok ? await acRes.json() : [];
      const res = await supabase(`/rest/v1/comments?id=eq.${commentId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deleted_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    const adminDelPostMatch = path.match(/^\/api\/v1\/admin\/posts\/(\d+)$/);
    if (adminDelPostMatch && request.method === "DELETE") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const postId = adminDelPostMatch[1];
      const res = await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deleted_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    if (adminDelPostMatch && request.method === "PATCH") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const postId = adminDelPostMatch[1];
      const body = await bodyJson();
      const title = sanitize(body?.title || "").slice(0, 80);
      const content = sanitize(body?.body || "").slice(0, 5e3);
      if (content.length < 5) return bad("body_too_short");
      const patch = { title, body: content };
      if (body && Object.prototype.hasOwnProperty.call(body, 'media_url')) {
        const mediaUrl = body.media_url ? String(body.media_url).slice(0, 1000) : null;
        if (mediaUrl && !/^https:\/\//.test(mediaUrl)) return bad('invalid_media_url');
        patch.media_url = mediaUrl;
      }
      const res = await supabase(`/rest/v1/posts?id=eq.${postId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(patch)
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    const adminCharMatch = path.match(/^\/api\/v1\/admin\/characters\/(\d+)$/);
    if (adminCharMatch && request.method === "PATCH") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const charId = adminCharMatch[1];
      const body = await bodyJson();
      const ALLOWED = [
        "display_name",
        "emoji",
        "group_type",
        "animal_type",
        "gender",
        "birthday",
        "age",
        "mbti",
        "personality",
        "likes",
        "dislikes",
        "hobby",
        "secret",
        "speech_style",
        "image_url",
        "color",
        "response_speed"
      ];
      const update = {};
      ALLOWED.forEach((k) => {
        if (body[k] !== void 0) update[k] = body[k] || null;
      });
      if (!Object.keys(update).length) return bad("no_fields_to_update");
      const res = await supabase(`/rest/v1/system_users?id=eq.${charId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(update)
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    if (path === "/api/v1/admin/characters" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const body = await bodyJson();
      const display_name = sanitize(body?.display_name || "").slice(0, 30);
      if (display_name.length < 1) return bad("display_name_required");
      const slugBase = display_name.replace(/[^a-zA-Z0-9가-힣]/g, "").slice(0, 10) || "char";
      const insert = {
        display_name,
        slug: `${slugBase}-${Date.now()}`,
        emoji: body?.emoji || "\u{1F642}",
        group_type: ["kindergarten", "daycare", "teacher"].includes(body?.group_type) ? body.group_type : "kindergarten",
        animal_type: sanitize(body?.animal_type || "").slice(0, 20) || null,
        gender: sanitize(body?.gender || "").slice(0, 10) || null,
        mbti: sanitize(body?.mbti || "").slice(0, 10) || null,
        personality: sanitize(body?.personality || "").slice(0, 200) || null,
        likes: sanitize(body?.likes || "").slice(0, 100) || null,
        dislikes: sanitize(body?.dislikes || "").slice(0, 100) || null,
        hobby: sanitize(body?.hobby || "").slice(0, 100) || null,
        secret: sanitize(body?.secret || "").slice(0, 200) || null,
        speech_style: sanitize(body?.speech_style || "").slice(0, 200) || null
      };
      const res = await supabase("/rest/v1/system_users", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(insert)
      });
      if (!res.ok) {
        const t = await res.text();
        return bad(`supabase_error: ${t}`, 502);
      }
      const created = await res.json();
      return json({ ok: true, character: created[0] }, 201);
    }
    if (path === "/api/v1/admin/upload-image" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const formData = await request.formData();
      const file = formData.get("image");
      const charId = formData.get("character_id");
      if (!file || !charId) return bad("missing_image_or_character_id");
      const ext = (file.name || "img").split(".").pop().toLowerCase() || "jpg";
      const filename = `characters/${charId}.${ext}`;
      const buffer = await file.arrayBuffer();
      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            "Content-Type": file.type || "image/jpeg",
            "x-upsert": "true"
          },
          body: buffer
        }
      );
      if (!upRes.ok) {
        const t = await upRes.text();
        return bad(`storage_upload_failed: ${t}`, 502);
      }
      const imageUrl = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      if (!String(charId).startsWith("temp_")) {
        await supabase(`/rest/v1/system_users?id=eq.${charId}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ image_url: imageUrl })
        });
      }
      return json({ ok: true, image_url: imageUrl });
    }
    if (path === "/api/v1/admin/upload-media" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const formData = await request.formData();
      const file = formData.get("file");
      const mediaType = formData.get("type") || "image";
      if (!file) return bad("missing_file");
      const ts = Date.now();
      const ext = (file.name || "file").split(".").pop().toLowerCase();
      const filename = `notices/${mediaType}/${ts}.${ext}`;
      const buffer = await file.arrayBuffer();
      const upRes = await fetch(
        `${env.SUPABASE_URL}/storage/v1/object/rainbowkidz/${filename}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            "Content-Type": file.type || "application/octet-stream",
            "x-upsert": "true"
          },
          body: buffer
        }
      );
      if (!upRes.ok) {
        const t = await upRes.text();
        return bad(`storage_upload_failed: ${t}`, 502);
      }
      const url2 = `${env.SUPABASE_URL}/storage/v1/object/public/rainbowkidz/${filename}`;
      return json({ ok: true, url: url2, type: mediaType });
    }
    if (path === "/api/v1/admin/posts" && request.method === "GET") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "50"), 100);
      const authorType = url.searchParams.get("author_type");
      let filter = `&deleted_at=is.null`;
      if (authorType && authorType !== "all") filter += `&author_type=eq.${authorType}`;
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,scheduled_at,author_type,is_notice,comment_count,system_user_id,guest_id,system_users(display_name,emoji),guests(nickname)${filter}&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      const posts = await res.json();
      const ids = posts.map((p) => p.id);
      let yarMap = {};
      if (ids.length) {
        const yrRes = await supabase(`/rest/v1/post_likes?select=post_id&post_id=in.(${ids.join(",")})`);
        if (yrRes.ok) {
          const yars = await yrRes.json();
          yars.forEach((y) => {
            yarMap[y.post_id] = (yarMap[y.post_id] || 0) + 1;
          });
        }
      }
      const postsWithYar = posts.map((p) => ({
        ...p,
        yar_count: yarMap[p.id] || 0
      }));
      return json({ ok: true, posts: postsWithYar });
    }
    if (path === "/api/v1/admin/notices" && request.method === "GET") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "20"), 50);
      const res = await supabase(
        `/rest/v1/posts?select=id,title,body,created_at,media_url,system_users(display_name,emoji)&is_notice=eq.true&deleted_at=is.null&order=created_at.desc&limit=${limit}`
      );
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, notices: await res.json() });
    }
    if (path === "/api/v1/admin/notices" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const body = await bodyJson();
      const title = sanitize(body?.title || "").slice(0, 80);
      const content = sanitize(body?.body || "").slice(0, 5e3);
      if (title.length < 2) return bad("title_too_short");
      if (content.length < 5) return bad("body_too_short");
      let sysId = body?.character_id ? Number(body.character_id) : null;
      if (!sysId) {
        const cRes = await supabase("/rest/v1/system_users?select=id,group_type&order=id.asc");
        if (!cRes.ok) return bad("supabase_error", 502);
        const chars = await cRes.json();
        if (!chars.length) return bad("no_characters_found");
        const teacher = chars.find((c) => c.group_type === "teacher");
        sysId = (teacher || chars[0]).id;
      }
      const boardId = await getBoardId("classroom");
      if (!boardId) return bad("board_not_found", 404);
      const pRes = await supabase("/rest/v1/posts", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          board_id: boardId,
          author_type: "system",
          system_user_id: sysId,
          title,
          body: content,
          content_type: "system",
          is_notice: true,
          media_url: body?.media_url || null
        })
      });
      if (!pRes.ok) return bad("supabase_error", 502);
      return json({ ok: true, post: (await pRes.json())[0] }, 201);
    }
    const adminDelNoticeMatch = path.match(/^\/api\/v1\/admin\/notices\/(\d+)$/);
    if (adminDelNoticeMatch && request.method === "DELETE") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const noticeId = adminDelNoticeMatch[1];
      const res = await supabase(`/rest/v1/posts?id=eq.${noticeId}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deleted_at: (/* @__PURE__ */ new Date()).toISOString() })
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    if (path === "/api/v1/admin/scheduled-comments" && request.method === "GET") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const postId = url.searchParams.get("post_id");
      if (!postId) return bad("post_id_required");
      const now = (/* @__PURE__ */ new Date()).toISOString();
      const res = await supabase(
        `/rest/v1/comments?select=id,body,created_at,scheduled_at,nickname,system_user_id&post_id=eq.${postId}&deleted_at=is.null&scheduled_at.gt.${now}&order=scheduled_at.asc`
      );
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, comments: await res.json() });
    }
    if (path === "/api/v1/admin/banned-words" && request.method === "GET") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const res = await supabase("/rest/v1/banned_words?select=id,word,created_at&order=created_at.desc");
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, words: await res.json() });
    }
    if (path === "/api/v1/admin/banned-words" && request.method === "POST") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const body = await bodyJson();
      const word = sanitize(body?.word || "").trim().slice(0, 50);
      if (!word) return bad("word_required");
      const res = await supabase("/rest/v1/banned_words", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ word })
      });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true, entry: (await res.json())[0] }, 201);
    }
    const adminDelWordMatch = path.match(/^\/api\/v1\/admin\/banned-words\/(\d+)$/);
    if (adminDelWordMatch && request.method === "DELETE") {
      if (!await isAdmin()) return bad("unauthorized", 401);
      const wordId = adminDelWordMatch[1];
      const res = await supabase(`/rest/v1/banned_words?id=eq.${wordId}`, { method: "DELETE" });
      if (!res.ok) return bad("supabase_error", 502);
      return json({ ok: true });
    }
    return json({ ok: false, error: "not_found" }, 404);
  }
};
export {
  worker_default as default
};
//# sourceMappingURL=worker.js.map

