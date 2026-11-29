-- Migration: sync_group_totals_handle_group_change
-- Mục tiêu: khi một dòng bookings/payment_history đổi group_id (UPDATE),
-- tính lại tổng cho CẢ group cũ (OLD.group_id) lẫn group mới (NEW.group_id).
-- Trước đây hàm chỉ tính NEW.group_id → group cũ giữ grand_total/net_revenue cũ
-- (bẫy gặp khi gộp group tay ngày 29/11/2026).
-- Hàm dùng chung cho 2 trigger:
--   trg_bookings_sync_group_totals (bookings)
--   trg_payment_sync_net_revenue   (payment_history)
-- Không đổi signature, không đổi dữ liệu. Revert được (CREATE OR REPLACE bản cũ).
-- Giữ nguyên SECURITY DEFINER + search_path 'pg_temp' (mọi tên bảng đã ghi rõ schema).

CREATE OR REPLACE FUNCTION public.sync_group_net_revenue()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_temp'
AS $function$
DECLARE
  v_group_ids   UUID[];
  v_group_id    UUID;
  v_total_grand INTEGER;
  v_fee_rate    NUMERIC;
  v_net         INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_group_ids := ARRAY[OLD.group_id];
  ELSIF TG_OP = 'UPDATE' AND OLD.group_id IS DISTINCT FROM NEW.group_id THEN
    -- Dòng chuyển group: tính lại cả hai
    v_group_ids := ARRAY[OLD.group_id, NEW.group_id];
  ELSE
    v_group_ids := ARRAY[NEW.group_id];
  END IF;

  FOREACH v_group_id IN ARRAY v_group_ids LOOP
    CONTINUE WHEN v_group_id IS NULL;

    SELECT channel_fee_rate INTO v_fee_rate
      FROM public.groups
     WHERE id = v_group_id;

    CONTINUE WHEN NOT FOUND;

    SELECT COALESCE(SUM(grand_total), 0) INTO v_total_grand
      FROM public.bookings
     WHERE group_id   = v_group_id
       AND is_deleted = FALSE
       AND status    != 'cancelled';

    v_net := ROUND(v_total_grand * (1.0 - v_fee_rate));

    UPDATE public.groups
       SET grand_total = v_total_grand,
           net_revenue  = v_net,
           updated_at   = NOW()
     WHERE id = v_group_id;
  END LOOP;

  RETURN NULL;
END;
$function$;

-- ACL hiện tại: chỉ postgres + service_role (trigger function, không gọi trực tiếp).
-- CREATE OR REPLACE giữ ACL; REVOKE lại cho chắc.
REVOKE ALL ON FUNCTION public.sync_group_net_revenue() FROM PUBLIC, anon, authenticated;
