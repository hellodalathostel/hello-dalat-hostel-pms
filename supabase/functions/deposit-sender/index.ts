// supabase/functions/deposit-sender/index.ts
// Gửi QR cọc (VietQR động) + info group vào Telegram để forward sang Zalo.
// Đơn vị = GROUP. Trigger: nút PMS thủ công + auto sau create_group_booking_txn.
// I/O thuần. Auth: verify_jwt (config.toml) + auth.getUser() fail-closed.
// Default cọc = tổng 1 đêm đầu group (decision 2026-06-12). Nhập tay override.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.105.0";
import QRCode from "npm:qrcode@1.5.4";

// ── Secrets: fail-closed toàn bộ, KHÔNG fallback (nhất là bank account) ──
function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Thiếu secret ${name}`);
  return value;
}

const SUPABASE_URL = requireEnv("SUPABASE_URL");
const SERVICE_ROLE = requireEnv("SUPABASE_SERVICE_ROLE_KEY");
const ANON_KEY = requireEnv("SUPABASE_ANON_KEY");
const TELEGRAM_TOKEN = requireEnv("TELEGRAM_BOT_TOKEN");
const CHAT_ID = requireEnv("TELEGRAM_CHAT_ID");
const BANK_BIN = requireEnv("HOSTEL_BANK_BIN");
const BANK_ACCOUNT = requireEnv("HOSTEL_BANK_ACCOUNT");
const BANK_NAME = requireEnv("HOSTEL_BANK_NAME");
const BANK_LABEL = requireEnv("HOSTEL_BANK_LABEL"); // tên hiển thị, vd "Vietcombank"

const AUTO_ALLOWED_SOURCES = ["Facebook", "Gọi điện/Zalo", "Khách quen"];

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

// Escape HTML cho Telegram parse_mode=HTML (Nguyên tắc 8)
function escapeHtml(s: string): string {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// "2026-11-27" (hoặc ISO có giờ) → "27/11/2026"; không khớp thì giữ nguyên
function fmtDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso ?? "");
}

function fmtVND(n: number): string {
  return new Intl.NumberFormat("vi-VN").format(Math.round(n)) + "đ";
}

// ── VietQR tự sinh (chuẩn NAPAS/EMVCo) ──
// img.vietqr.io trả SVG (QR vẽ bằng path) thay vì PNG → Telegram IMAGE_PROCESS_FAILED.
// Tự dựng payload + render PNG, không phụ thuộc dịch vụ ngoài.
function tlv(id: string, value: string): string {
  return id + String(value.length).padStart(2, "0") + value;
}

// CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF) theo EMVCo
function crc16(s: string): string {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function buildVietQrPayload(amount: number, addInfo: string): string {
  const merchant = tlv("00", "A000000727")
    + tlv("01", tlv("00", BANK_BIN) + tlv("01", BANK_ACCOUNT))
    + tlv("02", "QRIBFTTA");
  const body = tlv("00", "01")
    + tlv("01", "12")
    + tlv("38", merchant)
    + tlv("53", "704")
    + tlv("54", String(Math.round(amount)))
    + tlv("58", "VN")
    + tlv("62", tlv("08", addInfo))
    + "6304";
  return body + crc16(body);
}

async function tgSendPhoto(png: Uint8Array<ArrayBuffer>, caption: string): Promise<void> {
  const form = new FormData();
  form.append("chat_id", CHAT_ID);
  form.append("caption", caption);
  form.append("parse_mode", "HTML");
  form.append("photo", new Blob([png], { type: "image/png" }), "qr.png");

  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  // Luôn check res.ok để không nuốt 400 (Nguyên tắc 8)
  if (!res.ok) throw new Error(`Telegram sendPhoto lỗi ${res.status}: ${await res.text()}`);
}

interface RoomInfo { room_name: string; check_in: string; check_out: string; nights: number; }
interface ServiceLine { name: string; qty: number; total: number; }

// Cấu thành grand_total — optional để hàm vẫn chạy nếu RPC chưa được migrate
interface DepositBreakdown {
  room_total?: number;
  services?: ServiceLine[] | null;
  services_total?: number;
  discount_total?: number;
  surcharge_tax_total?: number;
}

const MAX_SERVICE_LINES = 4;
const CAPTION_SAFE_LIMIT = 1000; // Telegram giới hạn caption 1024 ký tự

// Dòng chi tiết dưới "Tổng" để khách thấy tổng gồm những gì.
// detail=false: chỉ tổng từng nhóm, bỏ danh sách từng dịch vụ (khi caption quá dài).
function buildBreakdown(b: DepositBreakdown, detail: boolean): string {
  if (b.room_total === undefined) return ""; // RPC cũ → không có số liệu để tách
  const lines: string[] = [`   • Tiền phòng: ${fmtVND(b.room_total)}`];

  const svcTotal = b.services_total ?? 0;
  if (svcTotal > 0) {
    lines.push(`   • Dịch vụ: ${fmtVND(svcTotal)}`);
    if (detail && b.services?.length) {
      for (const sv of b.services.slice(0, MAX_SERVICE_LINES)) {
        const qty = Number(sv.qty) > 1 ? ` ×${Number(sv.qty)}` : "";
        lines.push(`      – ${sv.name}${qty}: ${fmtVND(sv.total)}`);
      }
      const rest = b.services.length - MAX_SERVICE_LINES;
      if (rest > 0) lines.push(`      – và ${rest} dịch vụ khác`);
    }
  }
  if ((b.discount_total ?? 0) > 0) lines.push(`   • Giảm giá: -${fmtVND(b.discount_total ?? 0)}`);
  if ((b.surcharge_tax_total ?? 0) > 0) lines.push(`   • Phụ phí/thuế: ${fmtVND(b.surcharge_tax_total ?? 0)}`);

  return escapeHtml(lines.join("\n")) + "\n";
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    // ── Auth fail-closed: bắt buộc user đăng nhập hợp lệ ──
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return jsonRes({ ok: false, error: "Thiếu Authorization" }, 401);
    }
    const authClient = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await authClient.auth.getUser();
    if (userErr || !userData?.user) {
      return jsonRes({ ok: false, error: "Không xác thực được người dùng" }, 401);
    }

    const payload = await req.json().catch(() => ({}));
    const groupId: string | undefined = payload.group_id;
    const isAuto: boolean = payload.auto === true;

    if (!groupId) return jsonRes({ ok: false, error: "Thiếu group_id" }, 400);

    // Validate deposit_amount runtime (nếu có truyền)
    let manualDeposit: number | undefined;
    if (payload.deposit_amount !== undefined) {
      const n = Number(payload.deposit_amount);
      if (!Number.isFinite(n) || n <= 0) {
        return jsonRes({ ok: false, error: "Số tiền cọc không hợp lệ" }, 400);
      }
      manualDeposit = n;
    }

    // Đọc group qua RPC (service_role)
    const admin = createClient(SUPABASE_URL, SERVICE_ROLE);
    const { data, error } = await admin.rpc("get_group_deposit_info", { p_group_id: groupId });
    if (error) throw new Error(`RPC get_group_deposit_info: ${error.message}`);
    if (!data) return jsonRes({ ok: false, error: "Không tìm thấy group" }, 404);

    const g = data as {
      customer_name: string; source: string; status: string;
      grand_total: number; first_night_total: number; paid: number;
      ref_code: string | null; rooms: RoomInfo[] | null;
    } & DepositBreakdown;

    // ── Chặn theo status ──
    if (isAuto) {
      // Auto: chỉ group active, nguồn cho phép, chưa thu tiền
      if (g.status !== "active") return jsonRes({ ok: true, skipped: `status=${g.status}` });
      if (!AUTO_ALLOWED_SOURCES.includes(g.source)) {
        return jsonRes({ ok: true, skipped: `source=${g.source}` });
      }
      if ((g.paid ?? 0) > 0) return jsonRes({ ok: true, skipped: "đã có paid" });
    } else {
      // Manual: chặn group đã hủy / đã checkout
      if (g.status === "cancelled" || g.status === "checked-out") {
        return jsonRes({ ok: false, error: `Không gửi cọc cho group ${g.status}` }, 400);
      }
    }

    // ── Validate dữ liệu group ──
    if (!g.grand_total || g.grand_total <= 0) {
      return jsonRes({ ok: false, error: "grand_total không hợp lệ" }, 400);
    }
    if (!g.ref_code) {
      return jsonRes({ ok: false, error: "Group không có booking active" }, 400);
    }
    if (!g.rooms?.length) {
      return jsonRes({ ok: false, error: "Group không có phòng active" }, 400);
    }

    // ── Cọc: thủ công nhập tay; auto = tổng 1 đêm đầu group (decision 12/06) ──
    const depositAmount = manualDeposit ?? g.first_night_total;

    // Không đoán: nếu 1 đêm đầu = 0 → báo lỗi thay vì gửi QR 0đ
    if (!depositAmount || depositAmount <= 0) {
      return jsonRes({ ok: false, error: "Không xác định được tiền cọc (giá 1 đêm đầu = 0)" }, 400);
    }

    // HARD-BLOCK: KHÔNG tự sửa tiền. Cọc vượt số còn lại → báo lỗi rõ ràng.
    const remaining = g.grand_total - (g.paid ?? 0);
    if (depositAmount > remaining) {
      return jsonRes({
        ok: false,
        error: `Tiền cọc ${fmtVND(depositAmount)} vượt số còn lại ${fmtVND(remaining)}`,
      }, 400);
    }

    // ── Dựng caption (escape text động) ──
    const transferNote = g.ref_code;
    const roomLines = g.rooms.map((r) =>
      `🛏 ${escapeHtml(r.room_name)}: ${escapeHtml(fmtDate(r.check_in))}→${escapeHtml(fmtDate(r.check_out))} (${r.nights} đêm)`
    ).join("\n");

    const paid = g.paid ?? 0;
    const paidLines = paid > 0
      ? `✅ Đã thu: ${escapeHtml(fmtVND(paid))}\n⏳ Còn lại: ${escapeHtml(fmtVND(remaining))}\n`
      : "";

    const makeCaption = (detail: boolean): string =>
      `🏨 <b>YÊU CẦU CỌC — ${escapeHtml(transferNote)}</b>\n\n` +
      `👤 ${escapeHtml(g.customer_name)}\n` +
      `${roomLines}\n\n` +
      `💰 Tổng: ${escapeHtml(fmtVND(g.grand_total))}\n` +
      buildBreakdown(g, detail) +
      paidLines +
      `🔸 Cọc: <b>${escapeHtml(fmtVND(depositAmount))}</b>\n\n` +
      `🏦 ${escapeHtml(BANK_LABEL)} — ${escapeHtml(BANK_ACCOUNT)} — ${escapeHtml(BANK_NAME)}\n` +
      `📝 Nội dung CK: <code>${escapeHtml(transferNote)}</code>`;

    // Quá dài (nhiều phòng + nhiều dịch vụ) → bỏ danh sách từng dịch vụ, giữ tổng từng nhóm
    let caption = makeCaption(true);
    if (caption.length > CAPTION_SAFE_LIMIT) caption = makeCaption(false);

    // 1 sendPhoto + caption đầy đủ — nguyên tử
    const qrPng = new Uint8Array(await QRCode.toBuffer(buildVietQrPayload(depositAmount, transferNote), {
      type: "png", errorCorrectionLevel: "M", margin: 4, width: 600,
    }));
    await tgSendPhoto(qrPng, caption);

    return jsonRes({ ok: true, ref_code: g.ref_code, deposit: depositAmount });
  } catch (e) {
    // Lỗi fetch của Deno có thể chứa URL Telegram (kèm bot token) → che trước khi log/trả về
    const msg = String(e).replaceAll(TELEGRAM_TOKEN, "***");
    console.error("deposit-sender:", msg);
    return jsonRes({ ok: false, error: msg }, 500);
  }
});
