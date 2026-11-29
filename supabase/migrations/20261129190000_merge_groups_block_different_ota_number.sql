-- Migration: merge_groups_block_different_ota_number
-- CREATE OR REPLACE merge_groups_txn (bản 20261129170100) + chặn gộp khi 2 group khác ota_booking_number.
-- Fix P1 (Codex review PR #43), Lead duyệt 29/11/2026. Không đổi signature/ACL.
-- Revert được: chạy lại nội dung hàm trong 20261129170100_merge_groups_txn.sql.
--
-- Gộp group nguồn (p_source_group_id) vào group đích (p_target_group_id).
-- PHỤ THUỘC: 20261129170000_sync_group_totals_handle_group_change.sql (chạy trước),
--   để trigger tự tính lại grand_total/net_revenue của CẢ 2 group khi bookings đổi group_id.
-- Quyết định (Hiếu duyệt 29/11/2026):
--   * groups.paid: CỘNG DỒN source.paid vào target (không tính lại từ payment_history,
--     vì 4 group cũ đang lệch paid ↔ payment_history; tính lại sẽ âm thầm đổi số).
--     Tiền không phát sinh mới, chỉ đổi chỗ cùng các dòng payment_history.
--   * Chặn khi 2 group khác source hoặc khác channel_fee_rate (net_revenue sẽ sai).
--   * Chặn khi 2 group khác ota_booking_number (NULL coi như một giá trị): booking-arrival-check
--     huỷ theo groups.ota_booking_number (index.ts ~381–419) rồi huỷ MỌI booking của group đó →
--     sau khi gộp, email huỷ của group đích huỷ luôn booking group nguồn, còn email huỷ của group
--     nguồn ra not_found (group nguồn đã xoá mềm).
--   * Chặn khi một trong hai group không còn booking active (booked/checked-in).
--   * Group nguồn: soft delete (is_deleted = true) + ghi chú, KHÔNG DELETE cứng.
--   * Không role-check: Owner và Staff đều gộp được (data access model 05/11/2026).
-- booking_services / booking_discounts / booking_guests gắn theo booking_id → tự đi theo.
-- Revert được: DROP FUNCTION public.merge_groups_txn(uuid, uuid, text).
-- Dữ liệu đã gộp thì KHÔNG tự tách lại được (cần làm tay).

CREATE OR REPLACE FUNCTION public.merge_groups_txn(
  p_target_group_id uuid,
  p_source_group_id uuid,
  p_note            text DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_target        public.groups%ROWTYPE;
  v_source        public.groups%ROWTYPE;
  v_moved_count   integer;
  v_target_codes  text;
  v_source_codes  text;
  v_merge_note    text;
BEGIN
  IF p_target_group_id IS NULL OR p_source_group_id IS NULL THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Thiếu group nguồn hoặc group đích.';
  END IF;

  IF p_target_group_id = p_source_group_id THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Không thể gộp một group vào chính nó.';
  END IF;

  -- Khoá 2 group theo thứ tự uuid để 2 lần gộp đồng thời không deadlock
  PERFORM 1
    FROM public.groups
   WHERE id IN (p_target_group_id, p_source_group_id)
   ORDER BY id
     FOR UPDATE;

  SELECT * INTO v_target FROM public.groups WHERE id = p_target_group_id;
  IF NOT FOUND OR v_target.is_deleted IS TRUE THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Không tìm thấy group đích hoặc group đích đã bị xoá.';
  END IF;

  SELECT * INTO v_source FROM public.groups WHERE id = p_source_group_id;
  IF NOT FOUND OR v_source.is_deleted IS TRUE THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Không tìm thấy group nguồn hoặc group nguồn đã bị xoá.';
  END IF;

  IF v_target.source IS DISTINCT FROM v_source.source THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Hai group khác nguồn đặt phòng (% / %), không gộp được.',
      v_target.source, v_source.source;
  END IF;

  IF v_target.channel_fee_rate IS DISTINCT FROM v_source.channel_fee_rate THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Hai group khác phí kênh (% / %), không gộp được.',
      v_target.channel_fee_rate, v_source.channel_fee_rate;
  END IF;

  IF v_target.ota_booking_number IS DISTINCT FROM v_source.ota_booking_number THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Hai group khác mã đặt phòng OTA (% / %), không gộp được — email huỷ từ OTA sẽ huỷ sai booking.',
      COALESCE(v_target.ota_booking_number, 'không có'), COALESCE(v_source.ota_booking_number, 'không có');
  END IF;

  -- Cả hai group phải còn ít nhất 1 booking đang hoạt động
  IF NOT EXISTS (
    SELECT 1 FROM public.bookings
     WHERE group_id = p_target_group_id
       AND (is_deleted IS NULL OR is_deleted = false)
       AND status IN ('booked', 'checked-in')
  ) THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Group đích không còn booking nào đang hoạt động (đã trả phòng hoặc huỷ hết).';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.bookings
     WHERE group_id = p_source_group_id
       AND (is_deleted IS NULL OR is_deleted = false)
       AND status IN ('booked', 'checked-in')
  ) THEN
    RAISE EXCEPTION 'MERGE_GROUPS: Group nguồn không còn booking nào đang hoạt động (đã trả phòng hoặc huỷ hết).';
  END IF;

  -- Mã booking để ghi chú (lấy trước khi chuyển)
  SELECT string_agg(code, ', ' ORDER BY check_in, code) INTO v_source_codes
    FROM public.bookings
   WHERE group_id = p_source_group_id
     AND (is_deleted IS NULL OR is_deleted = false);

  SELECT string_agg(code, ', ' ORDER BY check_in, code) INTO v_target_codes
    FROM public.bookings
   WHERE group_id = p_target_group_id
     AND (is_deleted IS NULL OR is_deleted = false);

  -- 1) Chuyển bookings (kể cả booking đã huỷ, để group nguồn không còn dòng mồ côi).
  --    Trigger trg_bookings_sync_group_totals tự tính lại tổng cả 2 group.
  --    Booking đã soft-delete giữ nguyên ở group nguồn (audit trail).
  UPDATE public.bookings
     SET group_id = p_target_group_id
   WHERE group_id = p_source_group_id
     AND (is_deleted IS NULL OR is_deleted = false);
  GET DIAGNOSTICS v_moved_count = ROW_COUNT;

  -- 2) Chuyển các bảng có FK trỏ vào groups
  UPDATE public.payment_history
     SET group_id = p_target_group_id
   WHERE group_id = p_source_group_id;

  UPDATE public.document_logs
     SET group_id = p_target_group_id
   WHERE group_id = p_source_group_id;

  UPDATE public.bot_leads
     SET group_id = p_target_group_id
   WHERE group_id = p_source_group_id;

  UPDATE public.booking_requests
     SET converted_group_id = p_target_group_id
   WHERE converted_group_id = p_source_group_id;

  -- trg_sync_ota_linked_group_id chỉ xử lý booking có external_ical_uid; cập nhật nốt phần còn lại
  UPDATE public.ota_calendar_feed
     SET linked_group_id = p_target_group_id
   WHERE linked_group_id = p_source_group_id;

  UPDATE brain.cancellation_sync_log
     SET group_id = p_target_group_id
   WHERE group_id = p_source_group_id;

  -- 3) Tiền đã thu: cộng dồn (xem quyết định ở đầu file)
  UPDATE public.groups
     SET paid = COALESCE(paid, 0) + COALESCE(v_source.paid, 0)
   WHERE id = p_target_group_id;

  -- 4) Soft delete group nguồn + ghi chú
  v_merge_note := format('[Đã gộp vào group %s (booking %s) lúc %s]%s',
    p_target_group_id,
    COALESCE(v_target_codes, '?'),
    to_char(now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI'),
    CASE WHEN NULLIF(btrim(p_note), '') IS NOT NULL THEN ' ' || btrim(p_note) ELSE '' END
  );

  UPDATE public.groups
     SET paid          = 0,
         is_deleted    = true,
         customer_note = CASE
                           WHEN NULLIF(btrim(customer_note), '') IS NULL THEN v_merge_note
                           ELSE customer_note || E'\n' || v_merge_note
                         END
   WHERE id = p_source_group_id;

  -- 5) Ghi chú ngắn ở group đích
  UPDATE public.groups
     SET customer_note = CASE
                           WHEN NULLIF(btrim(customer_note), '') IS NULL
                             THEN format('[Đã gộp group %s (booking %s)]', p_source_group_id, COALESCE(v_source_codes, '?'))
                           ELSE customer_note || E'\n' ||
                                format('[Đã gộp group %s (booking %s)]', p_source_group_id, COALESCE(v_source_codes, '?'))
                         END
   WHERE id = p_target_group_id;

  -- Đọc lại group đích sau khi trigger đã tính lại
  SELECT * INTO v_target FROM public.groups WHERE id = p_target_group_id;

  RETURN json_build_object(
    'target_group_id', p_target_group_id,
    'source_group_id', p_source_group_id,
    'moved_bookings',  v_moved_count,
    'grand_total',     v_target.grand_total,
    'paid',            v_target.paid,
    'remaining',       COALESCE(v_target.grand_total, 0) - COALESCE(v_target.paid, 0)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.merge_groups_txn(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.merge_groups_txn(uuid, uuid, text) TO authenticated, service_role;
