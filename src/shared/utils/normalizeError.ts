const formatVnd = (amount: number) =>
  new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(amount)

function mapKnownRpcMessage(message: string): string {
  // record_payment_txn (gọi trực tiếp hoặc lồng trong create_group_booking_txn khi ghi cọc).
  // Chỉ đọc message: create_group_booking_txn re-raise mọi lỗi với mã P0001 nên không dựa vào code.
  if (message.startsWith('OVERPAYMENT')) {
    const match = message.match(/số tiền (\d+) vượt quá số dư còn lại (-?\d+)/)
    if (match) {
      const remaining = Number(match[2])
      if (remaining <= 0) {
        return 'Booking đã thanh toán đủ, không thể ghi thêm tiền.'
      }
      return `Số tiền ${formatVnd(Number(match[1]))} vượt quá số dư còn lại ${formatVnd(remaining)}.`
    }
    return 'Số tiền vượt quá số dư còn lại của booking.'
  }

  // record_payment_idempotent_txn: cùng request_id nhưng khác group/số tiền/method (P0017)
  if (message.includes('REQUEST_ID_REUSED')) {
    return 'Mã giao dịch thanh toán đã dùng cho một khoản khác. Hãy đóng cửa sổ, mở lại rồi thử lại.'
  }

  // record_payment_idempotent_txn: thiếu p_request_id (P0016)
  if (message.includes('MISSING_REQUEST_ID')) {
    return 'Thiếu mã giao dịch thanh toán. Hãy tải lại trang rồi thử lại.'
  }

  if (message.includes('invalid input value for enum payment_method')) {
    return 'Phương thức thanh toán không hợp lệ.'
  }

  if (message.startsWith('BOOKING_NOT_FOUND')) {
    return 'Không tìm thấy booking.'
  }

  if (message.startsWith('BOOKING_DELETED')) {
    return 'Booking đã bị xoá.'
  }

  if (message.startsWith('BOOKING_NOT_EDITABLE: ')) {
    return message.replace('BOOKING_NOT_EDITABLE: ', '')
  }

  if (message.startsWith('ROOM_CONFLICT: ')) {
    return message.replace('ROOM_CONFLICT: ', '')
  }

  if (message.startsWith('INVALID_DATES')) {
    return 'Check-out phải sau check-in.'
  }

  // Rule 2: checkin_booking_txn chặn check-in trước ngày dự kiến — giữ câu tiếng Việt từ DB, bỏ mã lỗi
  if (message.startsWith('CHECKIN_TOO_EARLY')) {
    return message.replace(/^CHECKIN_TOO_EARLY:?\s*/, '') || 'Chưa đến ngày check-in dự kiến.'
  }

  // merge_groups_txn: mọi lỗi nghiệp vụ có dạng 'MERGE_GROUPS: <câu tiếng Việt>' — bỏ tiền tố
  if (message.startsWith('MERGE_GROUPS')) {
    return message.replace(/^MERGE_GROUPS:?\s*/, '') || 'Không gộp được hai group.'
  }

  if (message.startsWith('PERMISSION_DENIED')) {
    // Hiện đúng message từ DB (vd 'Chỉ Owner mới được huỷ booking đang checked-in.'), fallback câu chung
    return message.replace(/^PERMISSION_DENIED:?\s*/, '') || 'Không có quyền thực hiện thao tác này.'
  }

  return message
}

const ROOM_OVERLAP_MESSAGE =
  'Phòng vừa có booking khác trùng ngày. Hãy tải lại lịch phòng và chọn phòng/ngày khác.'

// exclusion_violation (23P01) từ constraint no_overlapping_bookings_* khi 2 request đua nhau
function isRoomOverlapViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  return code === '23P01' || (typeof message === 'string' && message.includes('no_overlapping_bookings'))
}

export function normalizeError(error: unknown): Error {
  if (isRoomOverlapViolation(error)) {
    if (error instanceof Error) {
      error.message = ROOM_OVERLAP_MESSAGE
      return error
    }
    return new Error(ROOM_OVERLAP_MESSAGE)
  }

  if (error instanceof Error) {
    error.message = mapKnownRpcMessage(error.message)
    return error
  }

  if (typeof error === 'string') {
    return new Error(mapKnownRpcMessage(error))
  }

  if (
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    typeof (error as Record<string, unknown>).message === 'string'
  ) {
    return new Error(mapKnownRpcMessage((error as { message: string }).message))
  }

  return new Error('Đã có lỗi không xác định xảy ra')
}
