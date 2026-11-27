-- ============================================================
-- 39_auto_cancel_exempt.sql — 자동취소 제외(관리자 지정) 열
--
-- 배경: 클라이언트 요청으로 특정 신청을 입금기한 경과 자동취소에서 미리 뺀다(어드민 신청 상세 버튼).
--   · auto_cancel_exempt     = true 면 자동취소 대상 아님. 기본 false.
--   · auto_cancel_exempt_at  = 제외 지정 시각(해제 시 NULL).
-- 이관: 2026-11-27 SFP-27-00039 를 auto_cancelled_at = 2000-01-01 표시로 임시 제외해 둠 → 같은 표시 건을 제외로 옮긴다.
--   auto_cancelled_at 표시는 남겨 둔다(새 코드 배포 전에도 계속 제외되도록). 어드민에서 '해제'하면 함께 비운다.
-- 영향: 열 추가 + 표시 건 1건 갱신. 기존 제약·RLS 변경 없음. 멱등.
-- 순서: 이 SQL 을 먼저 적용한 뒤 코드 배포. 반대로 하면 신청 관리 목록에 제외 표시가 안 보이고 cron 은 열 조회 실패로 아무것도 취소하지 않는다(안전 측).
-- ============================================================
ALTER TABLE applications ADD COLUMN IF NOT EXISTS auto_cancel_exempt    boolean NOT NULL DEFAULT false;
ALTER TABLE applications ADD COLUMN IF NOT EXISTS auto_cancel_exempt_at timestamptz;

COMMENT ON COLUMN applications.auto_cancel_exempt IS '관리자가 지정한 자동취소 제외. true 면 입금기한 경과 자동취소 대상 아님.';
COMMENT ON COLUMN applications.auto_cancel_exempt_at IS '자동취소 제외 지정 시각.';

UPDATE applications
   SET auto_cancel_exempt = true,
       auto_cancel_exempt_at = COALESCE(auto_cancel_exempt_at, '2026-11-27T00:00:00+09:00')
 WHERE auto_cancelled_at = '2000-01-01T00:00:00+00:00'
   AND auto_cancel_exempt = false;

-- 검증(읽기 전용):
--   SELECT application_no, status, auto_cancel_exempt, auto_cancel_exempt_at, auto_cancelled_at
--     FROM applications WHERE auto_cancel_exempt;
-- 복구: ALTER TABLE applications DROP COLUMN IF EXISTS auto_cancel_exempt, DROP COLUMN IF EXISTS auto_cancel_exempt_at;
