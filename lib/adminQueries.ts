import 'server-only'
import { supabaseAdmin } from './supabaseAdmin'
import { getSessionOccupancy } from './capacity'
import { formatPeriod, SCHEDULE_TYPE } from './display'
import { extractRentalQty, extractPrivateLesson } from './pricing'
import type {
  NoticeAdmin,
  InquiryAdmin,
  ApplicationAdmin,
  ParticipantAdmin,
  ApplicationStatus,
  ScheduleType,
  SessionAdmin,
  CourseOption,
  RefundRequestAdmin,
  RefundStatus,
  RefundOrigin,
  ModificationRequestAdmin,
  ModificationStatus,
  ModificationChange,
  CertificateRosterRow,
  CashReceiptAdminRow,
  CashReceiptKind,
  CashReceiptPurpose,
  CashReceiptStatus,
  PriceItemAdmin,
  SessionPriceOverride,
  SiteContent,
} from './types'
import type { SettlementDatum } from './settlement'
import { receivedAmount } from './refundMath'
import { modRefundTotals } from './refundLedger'

// 요청 join 공통 — application 은 SET NULL 이라 null 가능. 배열/객체 어느 형태든 정규화.
type JoinedApp = { application_no: string; applicant_name: string } | { application_no: string; applicant_name: string }[] | null
function pickApp(a: JoinedApp): { application_no: string | null; applicant_name: string | null } {
  const app = Array.isArray(a) ? a[0] : a
  return { application_no: app?.application_no ?? null, applicant_name: app?.applicant_name ?? null }
}

// 어드민 전체 조회 — service_role 이라 RLS 우회(미공개 공지·비밀 문의 원문 포함).
// 페이지(서버 컴포넌트)에서만 호출. 실패 시 빈 배열로 정규화(페이지 안 깨짐).

// 공지 전체(미공개 포함). 고정 먼저, 그다음 최신순.
export async function getAllNotices(): Promise<NoticeAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('notices')
    .select('id, title, content, category, is_pinned, is_published, published_at, created_at, updated_at')
    .order('is_pinned', { ascending: false })
    .order('created_at', { ascending: false })
  if (error) console.warn('[adminQueries] getAllNotices:', error)
  return (data as NoticeAdmin[]) ?? []
}

// 문의 전체(비밀글 원문·연락처 포함). 최신순.
export async function getAllInquiries(): Promise<InquiryAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('inquiries')
    .select('id, phone, name, title, content, is_secret, status, admin_reply, created_at, updated_at')
    .order('created_at', { ascending: false })
  if (error) console.warn('[adminQueries] getAllInquiries:', error)
  return (data as InquiryAdmin[]) ?? []
}

// 자동취소 관련 열(39 SQL auto_cancel_exempt, 32 SQL auto_cancelled_at·waitlist_released_at). 실패 시 빈 맵.
// restored = 자동취소 기록이 있는데 지금 취소 상태가 아닌 건(관리자 되돌림). 2000-01-01 은 임시 제외 표시라 제외.
const EXEMPT_MARK = '2000-01-01'
async function autoCancelInfo(): Promise<
  Map<string, { exempt: boolean; restored: boolean; waitlistReleasedAt: string | null }>
> {
  const out = new Map<string, { exempt: boolean; restored: boolean; waitlistReleasedAt: string | null }>()
  const { data, error } = await supabaseAdmin
    .from('applications')
    .select('id, status, auto_cancel_exempt, auto_cancelled_at, waitlist_released_at')
  if (error) {
    console.warn('[adminQueries] autoCancelInfo:', error.code ?? error.message)
    return out
  }
  type R = {
    id: string
    status: ApplicationStatus
    auto_cancel_exempt: boolean | null
    auto_cancelled_at: string | null
    waitlist_released_at: string | null
  }
  for (const r of (data as R[]) ?? []) {
    const mark = r.auto_cancelled_at?.startsWith(EXEMPT_MARK) ?? false
    out.set(r.id, {
      exempt: r.auto_cancel_exempt === true,
      restored: r.auto_cancelled_at != null && !mark && r.status !== 'cancelled',
      waitlistReleasedAt: r.waitlist_released_at,
    })
  }
  return out
}

// 신청 전체 — 세션(→과정)·참가자 조인. 뒷자리 원문은 실어보내지 않고 has_insurance 플래그만.
// 정렬: 입금완료 신고 대기(pending+claimed)를 최상단으로, 그다음 최신순.
export async function getAllApplications(): Promise<ApplicationAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('applications')
    .select(
      'id, application_no, applicant_name, phone, payer_name, session_id, room_type, room_spec, pkg_size, total_amount, refunded_amount, due_amount, due_claimed_at, due_settled_amount, status, is_waitlisted, payment_claimed_at, payment_claim_name, companion_memo, special_notes, referral_source, privacy_agreed, marketing_opt_in, price_breakdown, admin_memo, created_at, session:sessions(label, schedule_type, starts_on, ends_on, nights, course:courses(sport)), participants(id, name, gender, phone, lesson_level, rentals, birth_front, birth_back_enc, is_leader, line_amount, sort_order)',
    )
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[adminQueries] getAllApplications:', error)
    return []
  }
  // 수정 감액분(받은 돈 계산용, lib/refundMath). 조회 실패 시 0 으로 두고 목록은 그대로 보여 준다.
  const modTotals = await modRefundTotals().catch((e) => {
    console.warn('[adminQueries] modRefundTotals:', e?.code ?? e)
    return new Map<string, number>()
  })
  // 자동취소 관련 열 — 별도 조회(39 SQL 전이어도 목록은 그대로 보여 준다).
  const cancelInfo = await autoCancelInfo()

  type PartRow = {
    id: string
    name: string
    gender: 'male' | 'female' | null
    phone: string | null
    lesson_level: string | null
    rentals: Record<string, unknown> | null
    birth_front: string | null
    birth_back_enc: string | null
    is_leader: boolean
    line_amount: number
    sort_order: number
  }
  type Row = {
    id: string
    application_no: string
    applicant_name: string
    phone: string
    payer_name: string | null
    session_id: string | null
    room_type: 'group' | 'private' | null
    room_spec: string | null
    pkg_size: number | null
    total_amount: number
    refunded_amount: number
    due_amount: number
    due_claimed_at: string | null
    due_settled_amount: number | null
    status: ApplicationStatus
    is_waitlisted: boolean
    payment_claimed_at: string | null
    payment_claim_name: string | null
    companion_memo: string | null
    special_notes: string | null
    referral_source: string[] | null
    privacy_agreed: boolean | null
    marketing_opt_in: boolean
    price_breakdown: { meta?: Record<string, unknown> } | null
    admin_memo: string | null
    created_at: string
    session:
      | {
          label: string
          schedule_type: ScheduleType
          starts_on: string
          ends_on: string
          nights: number
          course: { sport: string } | { sport: string }[] | null
        }
      | null
    participants: PartRow[] | null
  }

  const rows: ApplicationAdmin[] = ((data as unknown as Row[]) ?? []).map((r) => {
    const st = r.session?.schedule_type ?? 'jikmu'
    const isJikmu = st === 'jikmu'
    const courseRaw = r.session?.course
    const course = Array.isArray(courseRaw) ? courseRaw[0] : courseRaw
    const participants: ParticipantAdmin[] = (r.participants ?? [])
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((p) => ({
        id: p.id,
        name: p.name,
        gender: p.gender,
        phone: p.phone,
        lesson_level: p.lesson_level,
        rentals: p.rentals ?? {},
        birth_front: p.birth_front,
        has_insurance: p.birth_back_enc != null,
        is_leader: p.is_leader,
        line_amount: p.line_amount,
      }))
    const claimed = r.payment_claimed_at != null
    return {
      id: r.id,
      application_no: r.application_no,
      applicant_name: r.applicant_name,
      phone: r.phone,
      payer_name: r.payer_name,
      kind: isJikmu ? 'jikmu' : 'jayul',
      schedule_type: st,
      program_sport: course?.sport ?? null,
      track_label: isJikmu ? '직무연수' : `자율패키지 · ${SCHEDULE_TYPE[st].label}`,
      session_id: r.session_id,
      session_label: r.session?.label ?? '',
      period: r.session ? formatPeriod(r.session.starts_on, r.session.ends_on, r.session.nights) : '',
      starts_on: r.session?.starts_on ?? '',
      room_type: r.room_type,
      room_spec: r.room_spec,
      pkg_size: r.pkg_size,
      total_amount: r.total_amount,
      refunded_amount: r.refunded_amount ?? 0,
      mod_refund_amount: modTotals.get(r.id) ?? 0,
      due_amount: r.due_amount ?? 0,
      due_claimed_at: r.due_claimed_at,
      due_settled_amount: r.due_settled_amount,
      status: r.status,
      is_waitlisted: r.is_waitlisted ?? false,
      payment_claimed_at: r.payment_claimed_at,
      payment_claim_name: r.payment_claim_name,
      companion_memo: r.companion_memo,
      special_notes: r.special_notes,
      referral_source: r.referral_source ?? [],
      privacy_agreed: r.privacy_agreed ?? false,
      marketing_opt_in: r.marketing_opt_in,
      // 자율 렌탈 '구매 수량'은 신청 단위(price_breakdown.meta) — 참가자별 배정 결과와 구분된다. [[rental-model]]
      rental_qty: extractRentalQty(r.price_breakdown),
      private_lesson: extractPrivateLesson(r.price_breakdown),
      admin_memo: r.admin_memo,
      created_at: r.created_at,
      participants,
      headcount: participants.length || 1,
      needs_review: r.status === 'pending' && claimed,
      payer_mismatch:
        claimed && r.payment_claim_name != null && r.payment_claim_name.trim() !== r.applicant_name.trim(),
      auto_cancel_exempt: cancelInfo.get(r.id)?.exempt ?? false,
      auto_cancel_restored: cancelInfo.get(r.id)?.restored ?? false,
      waitlist_released_at: cancelInfo.get(r.id)?.waitlistReleasedAt ?? null,
    }
  })

  // 정렬 = 신청순(created_at desc)만. 입금확인 대기 우선 최상단 구조는 폐기(오너 2026-07-09).
  // needs_review 필드는 유지(요청 배지/카운트용) — 순서에는 관여하지 않음.
  return rows
}

// 환불 요청 전체 — 연결 신청(번호·신청자명) 조인. 최신순.
export async function getAllRefundRequests(): Promise<RefundRequestAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('refund_requests')
    .select('*, application:applications(application_no, applicant_name)') // paid_amount(36 SQL) 유무와 무관하게 조회
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[adminQueries] getAllRefundRequests:', error)
    return []
  }
  type Row = {
    id: string
    application_id: string | null
    phone: string
    reason: string | null
    refund_account: string | null
    amount: number | null
    paid_amount?: number | null
    origin: RefundOrigin
    status: RefundStatus
    admin_memo: string | null
    created_at: string
    application: JoinedApp
  }
  return ((data as unknown as Row[]) ?? []).map((r) => ({
    id: r.id,
    application_id: r.application_id,
    ...pickApp(r.application),
    phone: r.phone,
    reason: r.reason,
    refund_account: r.refund_account,
    amount: r.amount,
    paid_amount: r.paid_amount ?? null,
    origin: r.origin,
    status: r.status,
    admin_memo: r.admin_memo,
    created_at: r.created_at,
  }))
}

// 수정 요청 전체 — 연결 신청 조인. 비밀글 원문 포함. 최신순.
export async function getAllModificationRequests(): Promise<ModificationRequestAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('modification_requests')
    .select('id, application_id, phone, changes, user_note, internal_note, is_secret, status, admin_reply, created_at, application:applications(application_no, applicant_name)')
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[adminQueries] getAllModificationRequests:', error)
    return []
  }
  type Row = {
    id: string
    application_id: string | null
    phone: string
    changes: ModificationChange[] | null
    user_note: string | null
    internal_note: string | null
    is_secret: boolean
    status: ModificationStatus
    admin_reply: string | null
    created_at: string
    application: JoinedApp
  }
  return ((data as unknown as Row[]) ?? []).map((r) => ({
    id: r.id,
    application_id: r.application_id,
    ...pickApp(r.application),
    phone: r.phone,
    changes: Array.isArray(r.changes) ? r.changes : [],
    user_note: r.user_note,
    internal_note: r.internal_note,
    is_secret: r.is_secret,
    status: r.status,
    admin_reply: r.admin_reply,
    created_at: r.created_at,
  }))
}

// 증명서 발급현황 — 연수완료(status='completed') 신청의 참가자 명단 × 수료증 발급 원장.
// 참가자 1행 = 발급 대상. certificate_requests(cert_type='completion') 존재 여부로 발급/대기 판정.
// ⚠ seed 09(certificate_requests.participant_id) 실행 후 동작.
export async function getCertificateRoster(): Promise<CertificateRosterRow[]> {
  const { data, error } = await supabaseAdmin
    .from('applications')
    .select(
      'id, application_no, applicant_name, phone, session:sessions(schedule_type, label, starts_on, ends_on, nights), participants(id, name, is_leader, sort_order, certificate_requests(id, cert_type, status, created_at))',
    )
    .eq('status', 'completed')
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[adminQueries] getCertificateRoster:', error)
    return []
  }

  type Cert = { id: string; cert_type: string; status: string; created_at: string }
  type Part = { id: string; name: string; is_leader: boolean; sort_order: number; certificate_requests: Cert[] | null }
  type Row = {
    id: string
    application_no: string
    applicant_name: string
    phone: string
    session: { schedule_type: ScheduleType; label: string; starts_on: string; ends_on: string; nights: number } | null
    participants: Part[] | null
  }

  const rows: CertificateRosterRow[] = []
  for (const r of (data as unknown as Row[]) ?? []) {
    const st = r.session?.schedule_type ?? 'jikmu'
    const isJikmu = st === 'jikmu'
    const trackLabel = isJikmu ? '직무연수' : `자율패키지 · ${SCHEDULE_TYPE[st].label}`
    const period = r.session ? formatPeriod(r.session.starts_on, r.session.ends_on, r.session.nights) : ''
    const sessionLabel = r.session?.label ?? '(차수 미정)'
    const parts = (r.participants ?? []).slice().sort((a, b) => a.sort_order - b.sort_order)
    for (const p of parts) {
      const cert = (p.certificate_requests ?? []).find((c) => c.cert_type === 'completion')
      rows.push({
        participant_id: p.id,
        application_id: r.id,
        application_no: r.application_no,
        applicant_name: r.applicant_name,
        phone: r.phone,
        participant_name: p.name,
        is_leader: p.is_leader,
        kind: isJikmu ? 'jikmu' : 'jayul',
        session_label: sessionLabel,
        track_label: trackLabel,
        period,
        issued: cert != null,
        certificate_id: cert?.id ?? null,
        issued_at: cert?.created_at ?? null,
      })
    }
  }
  return rows
}

// 현금영수증 발급현황 — cash_receipts 원장(발급/취소 이벤트) × 신청(번호·신청자·차수) 조인. 최신순.
// 무통장 입금확인 시 자동발급되므로 여기선 이력 조회가 주(수동 발급 버튼 없음). [[cash-receipt-spec]]
export async function getCashReceipts(): Promise<CashReceiptAdminRow[]> {
  const { data, error } = await supabaseAdmin
    .from('cash_receipts')
    .select(
      'id, kind, purpose, identifier, amount, status, approval_no, issued_at, created_at, application:applications(application_no, applicant_name, session:sessions(label, schedule_type))',
    )
    .order('created_at', { ascending: false })
  if (error) {
    console.warn('[adminQueries] getCashReceipts:', error)
    return []
  }
  type SessRow = { label: string; schedule_type: ScheduleType } | { label: string; schedule_type: ScheduleType }[] | null
  type AppRow =
    | { application_no: string; applicant_name: string; session: SessRow }
    | { application_no: string; applicant_name: string; session: SessRow }[]
    | null
  type Row = {
    id: string
    kind: CashReceiptKind
    purpose: CashReceiptPurpose
    identifier: string
    amount: number
    status: CashReceiptStatus
    approval_no: string | null
    issued_at: string | null
    created_at: string
    application: AppRow
  }
  return ((data as unknown as Row[]) ?? []).map((r) => {
    const app = Array.isArray(r.application) ? r.application[0] : r.application
    const sess = app ? (Array.isArray(app.session) ? app.session[0] : app.session) : null
    const st = sess?.schedule_type ?? null
    return {
      id: r.id,
      application_no: app?.application_no ?? null,
      applicant_name: app?.applicant_name ?? null,
      kind: r.kind,
      purpose: r.purpose,
      identifier: r.identifier,
      amount: r.amount,
      status: r.status,
      approval_no: r.approval_no,
      issued_at: r.issued_at,
      created_at: r.created_at,
      session_label: sess?.label ?? null,
      program_kind: st == null ? null : st === 'jikmu' ? 'jikmu' : 'jayul',
    }
  })
}

// 연수 차수 전체 — 프로그램(course.name) 조인 + 회차별 신청현황(점유/예비) 집계. 시작일 오름차순.
export async function getAllSessions(): Promise<SessionAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('sessions')
    .select(
      'id, course_id, label, schedule_type, starts_on, ends_on, nights, capacity, is_active, sort_order, course:courses(name)',
    )
    .order('starts_on', { ascending: true })
  if (error) {
    console.warn('[adminQueries] getAllSessions:', error)
    return []
  }
  type Row = {
    id: string
    course_id: string
    label: string
    schedule_type: ScheduleType
    starts_on: string
    ends_on: string
    nights: number
    capacity: number
    is_active: boolean
    sort_order: number
    course: { name: string } | { name: string }[] | null
  }
  const rows = (data as unknown as Row[]) ?? []
  const occ = await getSessionOccupancy(rows.map((r) => r.id))
  return rows.map((r) => {
    const c = Array.isArray(r.course) ? r.course[0] : r.course
    const o = occ.get(r.id)
    return {
      id: r.id,
      course_id: r.course_id,
      course_name: c?.name ?? '—',
      label: r.label,
      schedule_type: r.schedule_type,
      starts_on: r.starts_on,
      ends_on: r.ends_on,
      nights: r.nights,
      capacity: r.capacity,
      is_active: r.is_active,
      sort_order: r.sort_order,
      occupied: o?.occupied ?? 0,
      waitlisted: o?.waitlisted ?? 0,
    }
  })
}

// 요금 전체(비활성 포함). 카테고리·sort_order 순. 공개 getPriceItems 와 달리 is_active 포함.
export async function getAllPriceItems(): Promise<PriceItemAdmin[]> {
  const { data, error } = await supabaseAdmin
    .from('price_items')
    .select('id, category, item_key, label, amount, is_active, sort_order')
    .order('category', { ascending: true })
    .order('sort_order', { ascending: true })
  if (error) {
    console.warn('[adminQueries] getAllPriceItems:', error)
    return []
  }
  return (data as PriceItemAdmin[]) ?? []
}

// 차수별 요금 오버라이드 전체 — 차수 편집(요금 조정) 모달에서 세션별로 인덱싱해 사용.
export async function getAllSessionOverrides(): Promise<SessionPriceOverride[]> {
  const { data, error } = await supabaseAdmin
    .from('session_price_overrides')
    .select('session_id, item_key, amount')
  if (error) {
    console.warn('[adminQueries] getAllSessionOverrides:', error)
    return []
  }
  return (data as SessionPriceOverride[]) ?? []
}

// 차수 폼 프로그램(과정) 선택지 — 활성 코스만.
export async function getSelectableCourses(): Promise<CourseOption[]> {
  const { data, error } = await supabaseAdmin
    .from('courses')
    .select('id, name, course_type, sport')
    .eq('is_active', true)
    .order('sort_order', { ascending: true })
  if (error) {
    console.warn('[adminQueries] getSelectableCourses:', error)
    return []
  }
  return (data as CourseOption[]) ?? []
}

// 정산 원자료 — 입금확정(paid+completed+refunded) 건만. 기준일=deposit_confirmed_at(null→created_at 폴백).
// 집계·수식은 lib/settlement 에서. 여기선 flat 하게만 내려준다.
export async function getSettlementData(): Promise<SettlementDatum[]> {
  const { data, error } = await supabaseAdmin
    .from('applications')
    .select(
      'id, application_no, applicant_name, payer_name, total_amount, refunded_amount, due_amount, status, deposit_confirmed_at, created_at, session:sessions(id, label, schedule_type, starts_on, ends_on, nights)',
    )
    .in('status', ['paid', 'completed', 'refunded'])
    .order('deposit_confirmed_at', { ascending: true })
  if (error) {
    console.warn('[adminQueries] getSettlementData:', error)
    return []
  }
  const modTotals = await modRefundTotals().catch((e) => {
    console.warn('[adminQueries] modRefundTotals:', e?.code ?? e)
    return new Map<string, number>()
  })
  type Row = {
    id: string
    application_no: string
    applicant_name: string
    payer_name: string | null
    total_amount: number
    refunded_amount: number | null
    due_amount: number | null
    status: 'paid' | 'completed' | 'refunded'
    deposit_confirmed_at: string | null
    created_at: string
    session:
      | { id: string; label: string; schedule_type: ScheduleType; starts_on: string; ends_on: string; nights: number }
      | { id: string; label: string; schedule_type: ScheduleType; starts_on: string; ends_on: string; nights: number }[]
      | null
  }
  return ((data as unknown as Row[]) ?? []).map((r) => {
    const s = Array.isArray(r.session) ? r.session[0] : r.session
    const st = s?.schedule_type ?? 'jikmu'
    return {
      id: r.id,
      applicationNo: r.application_no,
      applicantName: r.applicant_name,
      payerName: r.payer_name,
      kind: st === 'jikmu' ? 'jikmu' : 'jayul',
      sessionKey: s?.id ?? '__none__',
      sessionLabel: s?.label ?? '(회차 없음)',
      period: s ? formatPeriod(s.starts_on, s.ends_on, s.nights) : '',
      status: r.status,
      basisISO: r.deposit_confirmed_at ?? r.created_at,
      // 실수령 매출 = 받은 돈(total − 미수 추가입금 + 수정 감액분, lib/refundMath). 추가결제 확정 전엔 base만 잡힘.
      grossAmount: receivedAmount({ total_amount: r.total_amount, due_amount: r.due_amount, refunded_amount: r.refunded_amount, mod_refund_amount: modTotals.get(r.id) ?? 0 }),
      // 환불액 = 완료 환불 합계(refunded_amount). 전액환불(refunded)·부분환불(수정 감액·관리자 부분) 모두 반영.
      refundAmount: r.refunded_amount ?? 0,
    }
  })
}

// 정책 문서(개인정보처리방침 등) 단건 — 어드민 편집용. 미등록이면 null.
// 공개 조회는 lib/queries.getSiteContent(anon) 이고, 여기선 service_role(비공개 초안도 그대로 읽음).
export async function getSiteContentAdmin(key: string): Promise<SiteContent | null> {
  const { data, error } = await supabaseAdmin
    .from('site_contents')
    .select('id, key, title, body, sort_order')
    .eq('key', key)
    .maybeSingle()
  if (error) {
    console.warn('[adminQueries] getSiteContentAdmin:', error)
    return null
  }
  return (data as SiteContent) ?? null
}

// 차수 → 안내 공지 연결(1주일 전 안내 문자 #{공지URL}). notice_id 열(34_sms_templates_v2.sql) 미적용이면 null.
export async function getSessionNoticeLinks(): Promise<Record<string, string | null> | null> {
  const { data, error } = await supabaseAdmin.from('sessions').select('id, notice_id')
  if (error) {
    console.warn('[adminQueries] getSessionNoticeLinks:', error.code)
    return null
  }
  const out: Record<string, string | null> = {}
  for (const r of (data as { id: string; notice_id: string | null }[]) ?? []) out[r.id] = r.notice_id
  return out
}

// 안내 공지 선택지 — 제목·게시 여부만.
export async function getNoticeOptions(): Promise<{ id: string; title: string; is_published: boolean }[]> {
  const { data, error } = await supabaseAdmin
    .from('notices')
    .select('id, title, is_published')
    .order('created_at', { ascending: false })
  if (error) console.warn('[adminQueries] getNoticeOptions:', error.code)
  return (data as { id: string; title: string; is_published: boolean }[]) ?? []
}
