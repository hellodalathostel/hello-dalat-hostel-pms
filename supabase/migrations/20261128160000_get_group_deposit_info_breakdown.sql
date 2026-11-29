-- get_group_deposit_info: thêm chi tiết cấu thành grand_total để caption Telegram
-- ghi rõ Tiền phòng / Dịch vụ / Giảm giá / Phụ phí-thuế cho khách.
-- Chỉ THÊM key mới vào JSON, giữ nguyên mọi key cũ (tương thích ngược với deposit-sender cũ).
-- Công thức khớp trigger: grand_total = room_subtotal + surcharge + tax_amount
--                                       + SUM(booking_services.price*qty) - SUM(booking_discounts.amount)
-- (đã kiểm tra 28/11/2026: 246 group 120 ngày gần nhất, 0 group lệch).
-- Breaking: không. Revert: chạy lại migration 20260724122454_get_group_deposit_info.sql.

CREATE OR REPLACE FUNCTION public.get_group_deposit_info(p_group_id uuid)
RETURNS json
LANGUAGE sql
SECURITY DEFINER
SET search_path TO 'pg_temp'
AS $$
  SELECT json_build_object(
    'group_id',       g.id,
    'customer_name',  g.customer_name,
    'source',         g.source::text,
    'status',         g.status,
    'grand_total',    g.grand_total,
    -- Tong gia 1 dem dau = SUM(price_per_night) booking active. Default coc auto.
    'first_night_total', (SELECT COALESCE(SUM(b.price_per_night), 0)::integer
                          FROM public.bookings b
                          WHERE b.group_id = g.id
                            AND b.is_deleted = false
                            AND b.status <> 'cancelled'),
    'paid',           g.paid,
    -- Ma CK: code booking active dau tien (bo qua cancelled)
    'ref_code',       (SELECT b.code FROM public.bookings b
                       WHERE b.group_id = g.id
                         AND b.is_deleted = false
                         AND b.status <> 'cancelled'
                       ORDER BY b.created_at ASC LIMIT 1),
    -- Danh sach phong active
    'rooms',          (SELECT json_agg(json_build_object(
                          'room_name', r.name,
                          'check_in',  to_char(b.check_in,  'DD/MM/YYYY'),
                          'check_out', to_char(b.check_out, 'DD/MM/YYYY'),
                          'nights',    b.nights
                        ) ORDER BY b.check_in)
                       FROM public.bookings b
                       LEFT JOIN public.rooms r ON r.id = b.room_id
                       WHERE b.group_id = g.id
                         AND b.is_deleted = false
                         AND b.status <> 'cancelled'),
    -- ── Cấu thành grand_total (booking active) ──
    'room_total',     COALESCE((SELECT SUM(b.room_subtotal)::integer
                                FROM public.bookings b
                                WHERE b.group_id = g.id
                                  AND b.is_deleted = false
                                  AND b.status <> 'cancelled'), 0),
    -- Dịch vụ gộp theo tên, lớn nhất trước
    'services',       (SELECT json_agg(json_build_object(
                          'name',  x.name,
                          'qty',   x.qty,
                          'total', x.total
                        ) ORDER BY x.total DESC, x.name)
                       FROM (
                         SELECT COALESCE(s.name, 'Dịch vụ') AS name,
                                SUM(s.qty) AS qty,
                                SUM(s.price * s.qty)::integer AS total
                         FROM public.booking_services s
                         JOIN public.bookings b ON b.id = s.booking_id
                         WHERE b.group_id = g.id
                           AND b.is_deleted = false
                           AND b.status <> 'cancelled'
                         GROUP BY COALESCE(s.name, 'Dịch vụ')
                       ) x),
    'services_total', COALESCE((SELECT SUM(s.price * s.qty)::integer
                                FROM public.booking_services s
                                JOIN public.bookings b ON b.id = s.booking_id
                                WHERE b.group_id = g.id
                                  AND b.is_deleted = false
                                  AND b.status <> 'cancelled'), 0),
    'discount_total', COALESCE((SELECT SUM(d.amount)::integer
                                FROM public.booking_discounts d
                                JOIN public.bookings b ON b.id = d.booking_id
                                WHERE b.group_id = g.id
                                  AND b.is_deleted = false
                                  AND b.status <> 'cancelled'), 0),
    'surcharge_tax_total', COALESCE((SELECT SUM(COALESCE(b.surcharge, 0) + COALESCE(b.tax_amount, 0))::integer
                                     FROM public.bookings b
                                     WHERE b.group_id = g.id
                                       AND b.is_deleted = false
                                       AND b.status <> 'cancelled'), 0)
  )
  FROM public.groups g
  WHERE g.id = p_group_id AND g.is_deleted = false;
$$;

-- Giữ ACL: chỉ service_role (deposit-sender) được gọi
REVOKE ALL ON FUNCTION public.get_group_deposit_info(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_group_deposit_info(uuid) FROM anon;
REVOKE ALL ON FUNCTION public.get_group_deposit_info(uuid) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.get_group_deposit_info(uuid) TO service_role;
