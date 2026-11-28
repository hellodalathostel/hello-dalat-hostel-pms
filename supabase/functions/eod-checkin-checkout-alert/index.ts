// supabase/functions/eod-checkin-checkout-alert/index.ts
// Bao cao cuoi ngay (22:00 ICT) gui Telegram bot 1:
//   1) Booking den ngay check-in (check_in <= hom nay) nhung van 'booked' -> chua nhan phong / no-show
//   2) Booking den ngay check-out (check_out <= hom nay) nhung van 'checked-in' -> chua tra phong
// Gom ca booking qua han tu ngay truoc (khong de sot neu hom truoc chua xu ly).
// Chi DOC du lieu, khong sua gi. Cron goi bang service_role JWT (verify_jwt = true).
// Luat Telegram HTML: khong dung dau ngoac nhon trong text tinh, text dong qua escapeHtml().

import { createClient } from "jsr:@supabase/supabase-js@2";
import { reportRun } from "../_shared/heartbeat.ts";
import { todayVN, nightsBetween } from "../_shared/date-utils.ts";

const JOB = "eod-checkin-checkout-alert";
const TELEGRAM_BOT_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN")!;
const TELEGRAM_CHAT_ID = Deno.env.get("TELEGRAM_CHAT_ID")!;

interface Row {
  id: string;
  room_id: string;
  guest_name: string | null;
  check_in: string;
  check_out: string;
  status: string;
  group_id: string;
  groups: {
    source: string | null;
    ota_booking_number: string | null;
    grand_total: number | null;
    paid: number | null;
    is_deleted: boolean;
  };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fmtDate(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

function fmtMoney(n: number): string {
  return n.toLocaleString("vi-VN") + "đ";
}

function lineFor(b: Row, today: string, dueDate: string): string {
  const name = escapeHtml(b.guest_name?.trim() || "(chưa có tên)");
  const src = escapeHtml(b.groups.source ?? "");
  const ota = b.groups.ota_booking_number ? ` #${escapeHtml(b.groups.ota_booking_number)}` : "";
  const late = nightsBetween(dueDate, today);
  const lateTxt = late > 0 ? ` — ⏰ trễ ${late} ngày` : "";
  return `• <b>${escapeHtml(b.room_id)}</b> ${name} (${src}${ota}) ${fmtDate(b.check_in)}→${fmtDate(b.check_out)}${lateTxt}`;
}

async function sendTelegram(text: string): Promise<void> {
  const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text, parse_mode: "HTML" }),
  });
  // Bat buoc check res.ok — Telegram tra 400 khi HTML loi, neu khong check se mat tin am tham
  if (!res.ok) throw new Error(`Telegram sendMessage failed: ${res.status} ${await res.text()}`);
}

Deno.serve(async (req) => {
  const t0 = performance.now();
  const dryRun = new URL(req.url).searchParams.get("dry_run") === "1";

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const today = todayVN();
    const sel =
      "id, room_id, guest_name, check_in, check_out, status, group_id, groups!inner(source, ota_booking_number, grand_total, paid, is_deleted)";

    // Soft delete: loc is_deleted o CA bookings lan groups
    const [notIn, notOut] = await Promise.all([
      supabase.from("bookings").select(sel)
        .eq("status", "booked").lte("check_in", today)
        .eq("is_deleted", false).eq("groups.is_deleted", false)
        .order("check_in").order("room_id"),
      supabase.from("bookings").select(sel)
        .eq("status", "checked-in").lte("check_out", today)
        .eq("is_deleted", false).eq("groups.is_deleted", false)
        .order("check_out").order("room_id"),
    ]);
    if (notIn.error) throw new Error(`Query chua check-in: ${notIn.error.message}`);
    if (notOut.error) throw new Error(`Query chua check-out: ${notOut.error.message}`);

    const pendingIn = (notIn.data ?? []) as unknown as Row[];
    const pendingOut = (notOut.data ?? []) as unknown as Row[];

    const [y, m, d] = today.split("-");
    let msg = `🌙 <b>Chốt cuối ngày ${d}/${m}/${y}</b>\n`;

    if (pendingIn.length === 0 && pendingOut.length === 0) {
      msg += `\n✅ Mọi booking check-in / check-out hôm nay đã xử lý xong.`;
    } else {
      if (pendingIn.length > 0) {
        msg += `\n🛬 <b>Chưa check-in (${pendingIn.length})</b>\n`;
        for (const b of pendingIn) msg += lineFor(b, today, b.check_in) + "\n";
        msg += `→ Khách đến muộn, no-show hay quên bấm Nhận phòng?\n`;
      }
      if (pendingOut.length > 0) {
        msg += `\n🛫 <b>Chưa check-out (${pendingOut.length})</b>\n`;
        // Cong no tinh o cap group (groups.grand_total - groups.paid), hien 1 lan moi group
        const shownGroups = new Set<string>();
        for (const b of pendingOut) {
          let line = lineFor(b, today, b.check_out);
          if (!shownGroups.has(b.group_id)) {
            shownGroups.add(b.group_id);
            const debt = (b.groups.grand_total ?? 0) - (b.groups.paid ?? 0);
            if (debt > 0) line += ` — 💰 còn thu ${fmtMoney(debt)}`;
          }
          msg += line + "\n";
        }
        msg += `→ Khách gia hạn thêm đêm hay quên bấm Trả phòng?\n`;
      }
    }

    const detail = { date: today, pending_checkin: pendingIn.length, pending_checkout: pendingOut.length };

    if (dryRun) {
      return new Response(JSON.stringify({ dry_run: true, ...detail, message: msg }, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    await sendTelegram(msg.trim());
    await reportRun(JOB, "ok", t0, detail);
    return new Response(JSON.stringify({ ok: true, ...detail }), {
      headers: { "Content-Type": "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`${JOB} error:`, message);
    if (!dryRun) await reportRun(JOB, "error", t0, null, message);
    return new Response(JSON.stringify({ ok: false, error: message }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
