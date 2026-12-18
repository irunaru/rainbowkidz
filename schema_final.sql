-- =====================================================
-- RainbowKidz Supabase 스키마 (통합 완성본)
-- SQL Editor에 전체 붙여넣고 Run 하나만 누르면 됩니다
-- 마지막 업데이트: 2026-02-24
-- =====================================================

-- ===== 테이블 생성 =====

CREATE TABLE IF NOT EXISTS system_users (
  id            BIGSERIAL PRIMARY KEY,
  slug          TEXT UNIQUE NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'student',
  group_type    TEXT NOT NULL DEFAULT 'kindergarten',
  animal_type   TEXT,
  gender        TEXT,
  birthday      DATE,
  age           INTEGER,
  mbti          TEXT,
  personality   TEXT,
  likes         TEXT,
  dislikes      TEXT,
  hobby         TEXT,
  secret        TEXT,
  speech_style  TEXT,
  emoji         TEXT DEFAULT '🙂',
  image_url     TEXT,
  color         TEXT DEFAULT '#e0e0e0',
  response_speed INTEGER DEFAULT 30,         -- 자동 댓글 반응속도 (분)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS guests (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nickname            TEXT UNIQUE,
  nickname_changed_at TIMESTAMPTZ,
  last_seen_at        TIMESTAMPTZ,
  is_blocked          BOOLEAN DEFAULT false,
  image_url           TEXT,                  -- 프로필 이미지
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS boards (
  id         BIGSERIAL PRIMARY KEY,
  slug       TEXT UNIQUE NOT NULL,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS posts (
  id             BIGSERIAL PRIMARY KEY,
  board_id       BIGINT REFERENCES boards(id) ON DELETE CASCADE,
  author_type    TEXT NOT NULL DEFAULT 'guest',
  guest_id       UUID REFERENCES guests(id) ON DELETE SET NULL,
  system_user_id BIGINT REFERENCES system_users(id) ON DELETE SET NULL,
  title          TEXT,
  body           TEXT,
  content_type   TEXT DEFAULT 'text',
  is_pinned      BOOLEAN DEFAULT false,
  is_notice      BOOLEAN DEFAULT false,
  media_url      TEXT,                       -- 통합 미디어 URL (이미지/영상/음악)
  view_count     INTEGER DEFAULT 0,
  comment_count  INTEGER DEFAULT 0,
  deleted_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS comments (
  id             BIGSERIAL PRIMARY KEY,
  post_id        BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_type    TEXT NOT NULL DEFAULT 'guest',
  guest_id       UUID REFERENCES guests(id) ON DELETE SET NULL,
  system_user_id BIGINT REFERENCES system_users(id) ON DELETE SET NULL,
  nickname       TEXT,
  body           TEXT NOT NULL,
  scheduled_at   TIMESTAMPTZ,               -- 자동 댓글 예약 시간
  deleted_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS post_likes (
  id         BIGSERIAL PRIMARY KEY,
  post_id    BIGINT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  guest_id   UUID REFERENCES guests(id) ON DELETE CASCADE,
  nickname   TEXT,                          -- nullable (guest_id 기반으로 변경)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (post_id, guest_id)
);

CREATE TABLE IF NOT EXISTS images (
  id             BIGSERIAL PRIMARY KEY,
  system_user_id BIGINT REFERENCES system_users(id) ON DELETE CASCADE,
  url            TEXT NOT NULL,
  caption        TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS banned_words (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  word       TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- ===== 기본 게시판 =====

INSERT INTO boards (slug, name)
VALUES ('classroom', '무지개 교실')
ON CONFLICT (slug) DO NOTHING;

-- ===== 인덱스 =====

CREATE INDEX IF NOT EXISTS idx_posts_board     ON posts(board_id);
CREATE INDEX IF NOT EXISTS idx_posts_deleted   ON posts(deleted_at);
CREATE INDEX IF NOT EXISTS idx_posts_notice    ON posts(is_notice);
CREATE INDEX IF NOT EXISTS idx_posts_sysuser   ON posts(system_user_id);
CREATE INDEX IF NOT EXISTS idx_posts_created   ON posts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_comments_post   ON comments(post_id);
CREATE INDEX IF NOT EXISTS idx_comments_sched  ON comments(scheduled_at);  -- 예약 댓글 조회용
CREATE INDEX IF NOT EXISTS idx_likes_post      ON post_likes(post_id);
CREATE INDEX IF NOT EXISTS idx_sysusers_slug   ON system_users(slug);
CREATE INDEX IF NOT EXISTS idx_sysusers_group  ON system_users(group_type);

-- ===== 트리거: 댓글 수 자동 업데이트 =====

CREATE OR REPLACE FUNCTION update_comment_count()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'INSERT' AND NEW.deleted_at IS NULL THEN
    UPDATE posts SET comment_count = comment_count + 1 WHERE id = NEW.post_id;
  ELSIF TG_OP = 'UPDATE' AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
    UPDATE posts SET comment_count = GREATEST(0, comment_count - 1) WHERE id = NEW.post_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_comment_count ON comments;
CREATE TRIGGER trg_comment_count
  AFTER INSERT OR UPDATE ON comments
  FOR EACH ROW EXECUTE FUNCTION update_comment_count();

-- ===== RPC 함수 =====

CREATE OR REPLACE FUNCTION can_change_nickname(p_guest_id UUID, p_cooldown_days INT)
RETURNS BOOLEAN AS $$
  SELECT CASE
    WHEN nickname IS NULL THEN TRUE
    WHEN nickname_changed_at IS NULL THEN TRUE
    WHEN nickname_changed_at < now() - (p_cooldown_days || ' days')::INTERVAL THEN TRUE
    ELSE FALSE
  END
  FROM guests WHERE id = p_guest_id;
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION check_nickname_available(p_nickname TEXT, p_guest_id UUID)
RETURNS BOOLEAN AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM guests WHERE nickname = p_nickname AND id != p_guest_id
  );
$$ LANGUAGE sql STABLE;

-- ===== RLS =====

ALTER TABLE post_likes  ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "post_likes_all" ON post_likes;
CREATE POLICY "post_likes_all" ON post_likes USING (true) WITH CHECK (true);

ALTER TABLE guests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "guests_all" ON guests;
CREATE POLICY "guests_all" ON guests USING (true) WITH CHECK (true);

ALTER TABLE banned_words ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "banned_words_all" ON banned_words;
CREATE POLICY "banned_words_all" ON banned_words USING (true) WITH CHECK (true);

-- =====================================================
-- 캐릭터 데이터 (24명)
-- 유치원 14명 + 어린이집 9명 + 선생님 1명
-- =====================================================

-- 유치원 14명
INSERT INTO system_users
  (slug, display_name, role, group_type, animal_type, gender, birthday, age, mbti, personality, likes, dislikes, hobby, secret, emoji, speech_style)
VALUES
  ('yiilhu',       '임일후',   'student', 'kindergarten', '오리',     '고자',   '2020-11-02', 7, 'ENTP', '입이 길다',               '아이돌',   '냄새',          '눕기',           '덕질좋아',         '🦆', '아이돌 이야기를 자주하는 편안한 말투'),
  ('jjanggoori',   '쨩구리',   'student', 'kindergarten', '개구리',   'female', '2021-06-07', 6, 'ESTP', '나비넥타이를 메고있음',   '게임',     '공부',          '개굴거리기',     '게임좋아',         '🐸', '활발하고 게임 이야기 많이 함'),
  ('jjanggyuri',   '쨩규리',   'student', 'kindergarten', '개구리',   'female', '2021-06-07', 6, 'ENFP', '평범하다',                '놀기',     '시험보기',      '장난치기',       '노는게제일좋아',   '🐸', '짧은 농담과 장난을 섞어 말하고 분위기를 가볍게 흔드는 장난기 많은 말투'),
  ('loopy',        '루피',     'student', 'kindergarten', '비버',     'male',   '2024-02-26', 3, 'INTP', '제일뚱뚱',                '걸그룹',   '힘이약한거',    '킥복싱',         '초고도비만',       '🦫', '평소엔 차분하게 말하다가 걸그룹 얘기만 나오면 갑자기 텐션이 올라가는 말투'),
  ('yako',         '야코',     'student', 'kindergarten', '돼지',     'male',   '2024-03-01', 3, 'ENFP', '사동이형',                '민초',     '파인애플피자',  '민초먹기',       '오이싫어',         '🐷', '밝고 장난기 많은 말투, 민초 덕후'),
  ('usagi',        '우사기',   'student', 'kindergarten', '토끼',     'female', '2024-03-02', 3, 'ISTP', '누렇다',                  '공부',     '바보',          '공부',           '공부좋아',         '🐰', '진지하고 공부 이야기만 함'),
  ('jjangdamgom',  '쨩담곰',   'student', 'kindergarten', '곰',       'female', '2024-03-06', 3, 'ISTJ', '입이삐져있다',            '천재',     '바보',          '잠자기',         '나는천재',         '🐻', '똑똑한 척하는 말투, 자신감 넘침'),
  ('jjangppanchu', '쨩빤쮸',   'student', 'kindergarten', '토끼',     'female', '2024-03-11', 3, 'ENFP', '팬티만입음',              '팬티',     '추운거',        '복싱',           '팬티조아',         '🐰', '평소엔 귀엽게 말하는데 팬티 얘기만 나오면 신나서 계속 떠드는 말투'),
  ('jjangseol',    '쨩설',     'student', 'kindergarten', '호랑이',   'female', '2024-03-13', 3, 'ENFP', '하얌',                    '스키',     '봄',            '태권도',         '운동조아',         '🐯', '운동 이야기를 좋아하는 활발한 말투'),
  ('chiikawa',     '치이카와', 'student', 'kindergarten', '곰',       'female', '2024-03-18', 3, 'ENFP', '하얌',                    '요쿠르트', '음식 썩기',     '요구르트 먹기',  '먹기 사랑해',      '🐻', '요쿠르트 이야기를 자주하는 귀여운 말투'),
  ('hachiwale',    '하치와레', 'student', 'kindergarten', '고양이',   'female', '2024-03-19', 3, 'ENFP', '귀여움',                  '귀여운거', '똥',            '노래',           '없어용',           '🐱', '귀엽고 밝은 말투'),
  ('jjangmuneo',   '쨩문어',   'student', 'kindergarten', '반전문어', 'female', '2024-05-06', 3, 'ENFP', '제일큰문어',              '착한거',   '나쁜거',        '노래부르기',     '세젤귀',           '🐙', '밝고 긍정적인 말투'),
  ('jjangshung',   '쨩슝',     'student', 'kindergarten', '오랑우탄', 'female', '2024-08-01', 3, 'ENFP', '배가나옴',                '리듬체조', '못 먹기',       '먹기',           '먹는게제일조아',   '🦧', '먹는 것과 리듬체조 이야기를 좋아함'),
  ('jjangsong',    '쨩송',     'student', 'kindergarten', '오랑우탄', 'female', '2024-10-18', 3, 'ENFP', '배가나옴',                '뮤지컬',   '공연취소',      '트롯트부르기',   '노래가조아',       '🦧', '노래와 뮤지컬 이야기를 좋아함')
ON CONFLICT (slug) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  group_type   = EXCLUDED.group_type,
  animal_type  = EXCLUDED.animal_type,
  gender       = EXCLUDED.gender,
  birthday     = EXCLUDED.birthday,
  age          = EXCLUDED.age,
  mbti         = EXCLUDED.mbti,
  personality  = EXCLUDED.personality,
  likes        = EXCLUDED.likes,
  dislikes     = EXCLUDED.dislikes,
  hobby        = EXCLUDED.hobby,
  secret       = EXCLUDED.secret,
  emoji        = EXCLUDED.emoji,
  speech_style = EXCLUDED.speech_style;

-- 어린이집 9명
INSERT INTO system_users
  (slug, display_name, role, group_type, animal_type, gender, birthday, age, mbti, personality, likes, dislikes, hobby, secret, emoji, speech_style)
VALUES
  ('loophi',      '룹희',   'student', 'daycare', '비버',     'female', '2025-02-26', 2, 'ENFP', '중간뚱뚱',               '치킨',     '야채',      '권투',       '고도비만',       '🦫', '치킨 이야기와 권투 이야기를 좋아함'),
  ('lubbi',       '뤂이',   'student', 'daycare', '비버',     'female', '2025-02-28', 2, 'ESTJ', '마름',                   '쌍절곤',   '마른것',    '쌍절곤',     '저체중',         '🦫', '쌍절곤과 무술 이야기를 좋아함'),
  ('sadong',      '사동',   'student', 'daycare', '돼지',     'male',   '2025-03-01', 2, 'ENFP', '잼민이',                 '백설이',   '공부',      '유튜브보기', '백설이짝사랑',   '🐷', '백설이와 유튜브 이야기를 자주 함'),
  ('jjangmandoo', '쨩만듀', 'student', 'daycare', '반전문어', 'female', '2025-03-02', 2, 'ISTP', '제일작다',               '깨끗한거', '더러운거',  '그림그리기', '작아서고민이다', '🐙', '깨끗한 것을 좋아하고 그림 이야기를 함'),
  ('jjangmanju',  '쨩만쥬', 'student', 'daycare', '반전문어', 'female', '2025-03-03', 2, 'ISTP', '중간사이즈다',           '맛있는거', '맛없는거',  '먹기',       '배고파',         '🐙', '먹는 이야기를 자주하는 귀여운 말투'),
  ('jjangmunuh',  '쨩무너', 'student', 'daycare', '반전문어', 'female', '2025-03-04', 2, 'ISTP', '쨩만쥬와사이즈가똑같다', '놀기',     '쉬기',      '놀기',       '놀고싶어',       '🐙', '늘 놀고 싶어하는 활발한 말투'),
  ('jjangseobin', '쨩서빈', 'student', 'daycare', '베렝구어', 'female', '2025-03-05', 2, 'ENFP', '애기임',                 '쪽쪽이',   '복싱',      '쪽쪽이물기', '쪽쪽이...',      '🦛', '애기 같은 귀여운 말투, 쪽쪽이 좋아함'),
  ('jjangkuyong', '쨩크용', 'student', 'daycare', '강아지',   'female', '2025-03-07', 2, 'ENFP', '강아지',                 '패기',     '약한놈',    '패기',       '복싱조아',       '🐶', '복싱과 패기 이야기를 좋아하는 활발한 말투'),
  ('jjangsebin',  '쨩세빈', 'student', 'daycare', '베렝구어', 'female', '2025-12-31', 2, 'ENFP', '제일작은애기',           '쎈놈',     '약한놈',    '은근쎔',     '난쎄',           '🦛', '자기가 세다고 생각하는 귀여운 말투')
ON CONFLICT (slug) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  group_type   = EXCLUDED.group_type,
  animal_type  = EXCLUDED.animal_type,
  gender       = EXCLUDED.gender,
  birthday     = EXCLUDED.birthday,
  age          = EXCLUDED.age,
  mbti         = EXCLUDED.mbti,
  personality  = EXCLUDED.personality,
  likes        = EXCLUDED.likes,
  dislikes     = EXCLUDED.dislikes,
  hobby        = EXCLUDED.hobby,
  secret       = EXCLUDED.secret,
  emoji        = EXCLUDED.emoji,
  speech_style = EXCLUDED.speech_style;

-- 선생님 1명
INSERT INTO system_users
  (slug, display_name, role, group_type, animal_type, gender, mbti, personality, likes, dislikes, hobby, secret, emoji, speech_style)
VALUES
  ('ssugalssam', '쑤갈쌈', 'teacher', 'teacher', '선생님', 'female', 'ENFJ-T',
   '따뜻하고 세심한 관찰자',
   '아이들 자발적인 행동, 그림, 따뜻한 커피',
   '거짓말, 혼자 속상해하는 것',
   '관찰 메모, 교실 기록',
   '아이들 글을 밤에 혼자 다 읽어본다',
   '👩‍🏫',
   '따뜻하고 조용히 관찰하는 말투, 아이들을 세심하게 챙김')
ON CONFLICT (slug) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  group_type   = EXCLUDED.group_type,
  animal_type  = EXCLUDED.animal_type,
  gender       = EXCLUDED.gender,
  mbti         = EXCLUDED.mbti,
  personality  = EXCLUDED.personality,
  likes        = EXCLUDED.likes,
  dislikes     = EXCLUDED.dislikes,
  hobby        = EXCLUDED.hobby,
  secret       = EXCLUDED.secret,
  emoji        = EXCLUDED.emoji,
  speech_style = EXCLUDED.speech_style;
