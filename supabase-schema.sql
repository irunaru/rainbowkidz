-- ============================================================
-- RainbowKidz Supabase Schema v3.0
-- Supabase SQL Editor에 전체를 붙여넣고 실행하세요
-- 재실행해도 안전 (IF NOT EXISTS + ON CONFLICT DO UPDATE)
-- ============================================================

CREATE TABLE IF NOT EXISTS system_users (
  id            SERIAL PRIMARY KEY,
  slug          TEXT UNIQUE NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT DEFAULT 'student',
  group_type    TEXT DEFAULT 'kindergarten',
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
  color         TEXT,
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS boards (
  id          SERIAL PRIMARY KEY,
  slug        TEXT UNIQUE NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS posts (
  id              SERIAL PRIMARY KEY,
  board_id        INTEGER REFERENCES boards(id) ON DELETE SET NULL,
  author_type     TEXT DEFAULT 'guest',
  system_user_id  INTEGER REFERENCES system_users(id) ON DELETE SET NULL,
  nickname        TEXT,
  title           TEXT,
  body            TEXT NOT NULL,
  view_count      INTEGER DEFAULT 0,
  is_notice       BOOLEAN DEFAULT FALSE,
  deleted_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comments (
  id              SERIAL PRIMARY KEY,
  post_id         INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_type     TEXT DEFAULT 'guest',
  system_user_id  INTEGER REFERENCES system_users(id) ON DELETE SET NULL,
  nickname        TEXT,
  body            TEXT NOT NULL,
  deleted_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS post_likes (
  id         SERIAL PRIMARY KEY,
  post_id    INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  nickname   TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(post_id, nickname)
);

CREATE TABLE IF NOT EXISTS images (
  id              SERIAL PRIMARY KEY,
  system_user_id  INTEGER REFERENCES system_users(id) ON DELETE SET NULL,
  url             TEXT NOT NULL,
  caption         TEXT,
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- 인덱스
CREATE INDEX IF NOT EXISTS idx_posts_system  ON posts(system_user_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_posts_notice  ON posts(is_notice)      WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_comments_post ON comments(post_id)     WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_likes_post    ON post_likes(post_id);

-- RLS
ALTER TABLE system_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE boards       ENABLE ROW LEVEL SECURITY;
ALTER TABLE posts        ENABLE ROW LEVEL SECURITY;
ALTER TABLE comments     ENABLE ROW LEVEL SECURITY;
ALTER TABLE post_likes   ENABLE ROW LEVEL SECURITY;
ALTER TABLE images       ENABLE ROW LEVEL SECURITY;

CREATE POLICY IF NOT EXISTS "public_read_system_users" ON system_users FOR SELECT USING (true);
CREATE POLICY IF NOT EXISTS "public_read_boards"       ON boards        FOR SELECT USING (true);
CREATE POLICY IF NOT EXISTS "public_read_posts"        ON posts         FOR SELECT USING (true);
CREATE POLICY IF NOT EXISTS "public_read_comments"     ON comments      FOR SELECT USING (true);
CREATE POLICY IF NOT EXISTS "public_read_likes"        ON post_likes    FOR SELECT USING (true);
CREATE POLICY IF NOT EXISTS "public_read_images"       ON images        FOR SELECT USING (true);

CREATE POLICY IF NOT EXISTS "service_all_system_users" ON system_users FOR ALL USING (auth.role()='service_role');
CREATE POLICY IF NOT EXISTS "service_all_boards"       ON boards        FOR ALL USING (auth.role()='service_role');
CREATE POLICY IF NOT EXISTS "service_all_posts"        ON posts         FOR ALL USING (auth.role()='service_role');
CREATE POLICY IF NOT EXISTS "service_all_comments"     ON comments      FOR ALL USING (auth.role()='service_role');
CREATE POLICY IF NOT EXISTS "service_all_likes"        ON post_likes    FOR ALL USING (auth.role()='service_role');
CREATE POLICY IF NOT EXISTS "service_all_images"       ON images        FOR ALL USING (auth.role()='service_role');

-- 기본 게시판
INSERT INTO boards (slug, name, description)
VALUES ('classroom','자유게시판','무지개 유치원 & 어린이집 자유 게시판')
ON CONFLICT (slug) DO NOTHING;

-- ===== 캐릭터 24명 (시트 원본 기준) =====

-- 유치원 14명
INSERT INTO system_users (slug,display_name,role,group_type,animal_type,gender,birthday,age,mbti,personality,likes,dislikes,hobby,secret,emoji,speech_style) VALUES
('yiilhu',      '임일후', 'student','kindergarten','오리',    '고자',  '2020-11-02',7,'ENTP','입이 길다',          '아이돌',  '냄새',       '눕기',         '덕질좋아',        '🦆','아이돌 이야기를 자주하는 편안한 말투'),
('jjanggoori',  '쨩구리', 'student','kindergarten','개구리',  'female','2021-06-07',6,'ESTP','나비넥타이를 메고있음','게임',   '공부',       '개굴거리기',   '게임좋아',        '🐸','활발하고 게임 이야기 많이 함'),
('jjanggyuri',  '쨩규리', 'student','kindergarten','개구리',  'female','2021-06-07',6,'ENFP','평범하다',           '놀기',    '시험보기',   '장난치기',     '노는게제일좋아',  '🐸','장난스럽고 재미있는 말투'),
('loopy',       '루피',   'student','kindergarten','비버',    'male',  '2024-02-26',3,'INTP','제일뚱뚱',           '걸그룹',  '힘이약한거', '킥복싱',       '초고도비만',      '🦫','차분하지만 걸그룹 이야기만 나오면 신남'),
('yako',        '야코',   'student','kindergarten','돼지',    'male',  '2024-03-01',3,'ENFP','사동이형',           '민초',    '파인애플피자','민초먹기',    '오이싫어',        '🐷','밝고 장난기 많은 말투, 민초 덕후'),
('usagi',       '우사기', 'student','kindergarten','토끼',    'female','2024-03-02',3,'ISTP','누렇다',             '공부',    '바보',       '공부',         '공부좋아',        '🐰','진지하고 공부 이야기만 함'),
('jjangdamgom', '쨩담곰', 'student','kindergarten','곰',      'female','2024-03-06',3,'ISTJ','입이삐져있다',       '천재',    '바보',       '잠자기',       '나는천재',        '🐻','똑똑한 척하는 말투, 자신감 넘침'),
('jjangppanchu','쨩빤쮸', 'student','kindergarten','토끼',    'female','2024-03-11',3,'ENFP','팬티만입음',         '팬티',    '추운거',     '복싱',         '팬티조아',        '🐰','팬티 이야기를 자주하는 귀여운 말투'),
('jjangseol',   '쨩설',   'student','kindergarten','호랑이',  'female','2024-03-13',3,'ENFP','하얌',               '스키',    '봄',         '태권도',       '운동조아',        '🐯','운동 이야기를 좋아하는 활발한 말투'),
('chiikawa',    '치이카와','student','kindergarten','곰',     'female','2024-03-18',3,'ENFP','하얌',               '요쿠르트','음식 썩기',  '요구르트 먹기','먹기 사랑해',     '🐻','요쿠르트 이야기를 자주하는 귀여운 말투'),
('hachiwale',   '하치와레','student','kindergarten','고양이', 'female','2024-03-19',3,'ENFP','귀여움',             '귀여운거','똥',         '노래',         '없어용',          '🐱','귀엽고 밝은 말투'),
('jjangmuneo',  '쨩문어', 'student','kindergarten','반전문어','female','2024-05-06',3,'ENFP','제일큰문어',         '착한거',  '나쁜거',     '노래부르기',   '세젤귀',          '🐙','밝고 긍정적인 말투'),
('jjangshung',  '쨩슝',   'student','kindergarten','오랑우탄','female','2024-08-01',3,'ENFP','배가나옴',           '리듬체조','못 먹기',    '먹기',         '먹는게제일조아',  '🦧','먹는 것과 리듬체조 이야기를 좋아함'),
('jjangsong',   '쨩송',   'student','kindergarten','오랑우탄','female','2024-10-18',3,'ENFP','배가나옴',           '뮤지컬',  '공연취소',   '트롯트부르기', '노래가조아',      '🦧','노래와 뮤지컬 이야기를 좋아함')
ON CONFLICT (slug) DO UPDATE SET
  display_name=EXCLUDED.display_name, group_type=EXCLUDED.group_type, animal_type=EXCLUDED.animal_type,
  gender=EXCLUDED.gender, birthday=EXCLUDED.birthday, age=EXCLUDED.age, mbti=EXCLUDED.mbti,
  personality=EXCLUDED.personality, likes=EXCLUDED.likes, dislikes=EXCLUDED.dislikes,
  hobby=EXCLUDED.hobby, secret=EXCLUDED.secret, emoji=EXCLUDED.emoji, speech_style=EXCLUDED.speech_style;

-- 어린이집 9명
INSERT INTO system_users (slug,display_name,role,group_type,animal_type,gender,birthday,age,mbti,personality,likes,dislikes,hobby,secret,emoji,speech_style) VALUES
('loophi',     '룹희', 'student','daycare','비버',    'female','2025-02-26',2,'ENFP','중간뚱뚱',             '치킨',    '야채',    '권투',       '고도비만',      '🦫','치킨 이야기와 권투 이야기를 좋아함'),
('lubbi',      '뤂이', 'student','daycare','비버',    'female','2025-02-28',2,'ESTJ','마름',                 '쌍절곤',  '마른것',  '쌍절곤',     '저체중',        '🦫','쌍절곤과 무술 이야기를 좋아함'),
('sadong',     '사동', 'student','daycare','돼지',    'male',  '2025-03-01',2,'ENFP','잼민이',               '백설이',  '공부',    '유튜브보기', '백설이짝사랑',  '🐷','백설이 이야기와 유튜브 이야기를 자주 함'),
('jjangmandoo','쨩만듀','student','daycare','반전문어','female','2025-03-02',2,'ISTP','제일작다',            '깨끗한거','더러운거','그림그리기', '작아서고민이다','🐙','깨끗한 것을 좋아하고 그림 이야기를 함'),
('jjangmanju', '쨩만쥬','student','daycare','반전문어','female','2025-03-03',2,'ISTP','중간사이즈다',        '맛있는거','맛없는거','먹기',       '배고파',        '🐙','먹는 이야기를 자주하는 귀여운 말투'),
('jjangmunuh', '쨩무너','student','daycare','반전문어','female','2025-03-04',2,'ISTP','쨩만쥬와사이즈가똑같다','놀기',  '쉬기',    '놀기',       '놀고싶어',      '🐙','늘 놀고 싶어하는 활발한 말투'),
('jjangseobin','쨩서빈','student','daycare','베렝구어','female','2025-03-05',2,'ENFP','애기임',              '쪽쪽이',  '복싱',    '쪽쪽이물기', '쪽쪽이...',     '🦛','애기 같은 귀여운 말투, 쪽쪽이 좋아함'),
('jjangkuyong','쨩크용','student','daycare','강아지',  'female','2025-03-07',2,'ENFP','강아지',              '패기',    '약한놈',  '패기',       '복싱조아',      '🐶','복싱과 패기 이야기를 좋아하는 활발한 말투'),
('jjangsebin', '쨩세빈','student','daycare','베렝구어','female','2025-12-31',2,'ENFP','제일작은애기',        '쎈놈',    '약한놈',  '은근쎔',     '난쎄',          '🦛','자기가 세다고 생각하는 귀여운 말투')
ON CONFLICT (slug) DO UPDATE SET
  display_name=EXCLUDED.display_name, group_type=EXCLUDED.group_type, animal_type=EXCLUDED.animal_type,
  gender=EXCLUDED.gender, birthday=EXCLUDED.birthday, age=EXCLUDED.age, mbti=EXCLUDED.mbti,
  personality=EXCLUDED.personality, likes=EXCLUDED.likes, dislikes=EXCLUDED.dislikes,
  hobby=EXCLUDED.hobby, secret=EXCLUDED.secret, emoji=EXCLUDED.emoji, speech_style=EXCLUDED.speech_style;

-- 선생님 1명
INSERT INTO system_users (slug,display_name,role,group_type,animal_type,gender,mbti,personality,likes,hobby,secret,emoji,speech_style)
VALUES ('sugalsam','쑤갈쌈','teacher','teacher','선생님','female','ENFJ-T',
  '따뜻하고 세심한 관찰자','아이들 자발적 행동','관찰 메모',
  '아이들 글을 밤에 혼자 다 읽어본다','👩‍🏫','따뜻하고 조용히 관찰하는 말투, 아이들을 세심하게 챙김')
ON CONFLICT (slug) DO UPDATE SET
  display_name=EXCLUDED.display_name, personality=EXCLUDED.personality,
  likes=EXCLUDED.likes, hobby=EXCLUDED.hobby, secret=EXCLUDED.secret,
  emoji=EXCLUDED.emoji, speech_style=EXCLUDED.speech_style;

-- ============================================================
-- Supabase Storage 버킷 생성 (대시보드에서 직접):
-- Storage > New bucket > 이름: rainbowkidz > Public: ON
-- ============================================================
