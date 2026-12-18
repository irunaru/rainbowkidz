-- =====================================================
-- worker.js가 사용하는 원자적 카운터 RPC 함수들
-- Supabase 대시보드 → SQL Editor에서 1회 실행
-- (미실행 시 worker는 fallback으로 동작하지만, 실행 권장)
-- =====================================================

-- 조회수 +1
CREATE OR REPLACE FUNCTION increment_post_view(post_id BIGINT)
RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE posts
  SET view_count = COALESCE(view_count, 0) + 1
  WHERE id = post_id AND deleted_at IS NULL;
$$;

-- 댓글 수 +1
CREATE OR REPLACE FUNCTION increment_post_comment(post_id BIGINT)
RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE posts
  SET comment_count = COALESCE(comment_count, 0) + 1
  WHERE id = post_id;
$$;

-- 댓글 수 -1 (0 미만 방지)
CREATE OR REPLACE FUNCTION decrement_post_comment(post_id BIGINT)
RETURNS void
LANGUAGE sql SECURITY DEFINER AS $$
  UPDATE posts
  SET comment_count = GREATEST(COALESCE(comment_count, 0) - 1, 0)
  WHERE id = post_id;
$$;
