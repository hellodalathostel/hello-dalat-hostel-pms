import { useMemo, useState } from 'react'
import dayjs from 'dayjs'
import { Alert, Descriptions, Empty, Input, Modal, Select, Space, Spin, Typography } from 'antd'
import { useQuery } from '@tanstack/react-query'
import { supabase } from '@/api/supabase'
import { useMergeGroups } from '@/features/bookings/hooks/useMergeGroups'
import { formatVND } from './bookingDetailShared'

const { Text } = Typography

export interface MergeGroupCurrent {
  groupId: string
  customerName: string
  source: string | null
  channelFeeRate: number
  otaBookingNumber: string | null
  grandTotal: number
  paid: number
  bookingCodes: string[]
}

interface Props {
  open: boolean
  current: MergeGroupCurrent
  onClose: () => void
  // Gọi sau khi gộp thành công (drawer đóng, vì group hiện tại đã bị xoá mềm)
  onMerged: (targetGroupId: string) => void
}

// Dòng booking active kèm group (embed qua FK bookings.group_id → groups)
interface CandidateBookingRow {
  id: string
  code: string | null
  room_id: string
  check_in: string
  check_out: string
  status: string
  group_id: string
  groups: {
    id: string
    customer_name: string | null
    customer_phone: string | null
    source: string | null
    channel_fee_rate: number | null
    ota_booking_number: string | null
    grand_total: number | null
    paid: number | null
    is_deleted: boolean | null
  }
}

interface CandidateGroup {
  groupId: string
  customerName: string
  customerPhone: string | null
  grandTotal: number
  paid: number
  bookings: { code: string | null; roomId: string; checkIn: string; checkOut: string }[]
}

export function MergeGroupModal({ open, current, onClose, onMerged }: Props) {
  const [targetGroupId, setTargetGroupId] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const mergeMutation = useMergeGroups()

  const { data: candidates = [], isLoading, isError } = useQuery({
    queryKey: ['merge-group-candidates', current.groupId],
    enabled: open,
    staleTime: 30_000,
    gcTime: 5 * 60_000,
    queryFn: async (): Promise<CandidateGroup[]> => {
      const { data, error } = await supabase
        .from('bookings')
        .select(
          'id, code, room_id, check_in, check_out, status, group_id, groups!inner(id, customer_name, customer_phone, source, channel_fee_rate, ota_booking_number, grand_total, paid, is_deleted)',
        )
        .in('status', ['booked', 'checked-in'])
        .or('is_deleted.is.null,is_deleted.eq.false')
        .eq('groups.is_deleted', false)
        .neq('group_id', current.groupId)
        .order('check_in', { ascending: true })

      if (error) {
        throw error
      }

      const rows = (data ?? []) as unknown as CandidateBookingRow[]
      const byGroup = new Map<string, CandidateGroup>()

      for (const row of rows) {
        const g = row.groups
        // Chỉ giữ group cùng nguồn + cùng phí kênh (DB cũng chặn, đây là lọc trước cho UI)
        if ((g.source ?? null) !== (current.source ?? null)) continue
        if (Number(g.channel_fee_rate ?? 0) !== Number(current.channelFeeRate ?? 0)) continue
        // Khác mã OTA: email huỷ từ OTA sẽ huỷ sai booking (DB cũng chặn)
        if ((g.ota_booking_number ?? null) !== (current.otaBookingNumber ?? null)) continue

        const existing = byGroup.get(g.id)
        const bookingInfo = {
          code: row.code,
          roomId: row.room_id,
          checkIn: row.check_in,
          checkOut: row.check_out,
        }
        if (existing) {
          existing.bookings.push(bookingInfo)
        } else {
          byGroup.set(g.id, {
            groupId: g.id,
            customerName: g.customer_name ?? '—',
            customerPhone: g.customer_phone,
            grandTotal: g.grand_total ?? 0,
            paid: g.paid ?? 0,
            bookings: [bookingInfo],
          })
        }
      }

      return Array.from(byGroup.values())
    },
  })

  const target = useMemo(
    () => candidates.find((c) => c.groupId === targetGroupId) ?? null,
    [candidates, targetGroupId],
  )

  // Xem trước số sau khi gộp (chỉ để hiển thị — số thật do trigger DB tính, đọc lại sau khi gộp)
  const preview = target
    ? {
        grandTotal: target.grandTotal + current.grandTotal,
        paid: target.paid + current.paid,
      }
    : null

  const handleClose = () => {
    if (mergeMutation.isPending) return
    setTargetGroupId(null)
    setNote('')
    onClose()
  }

  const handleConfirm = async () => {
    if (!targetGroupId) return
    try {
      await mergeMutation.mutateAsync({
        targetGroupId,
        sourceGroupId: current.groupId,
        note,
      })
      setTargetGroupId(null)
      setNote('')
      onMerged(targetGroupId)
    } catch {
      // Lỗi đã hiện toast trong onError của useMergeGroups
    }
  }

  const options = candidates.map((c) => ({
    value: c.groupId,
    label: `${c.customerName}${c.customerPhone ? ` · ${c.customerPhone}` : ''} — ${c.bookings
      .map((b) => `P${b.roomId} ${dayjs(b.checkIn).format('DD/MM')}→${dayjs(b.checkOut).format('DD/MM')}`)
      .join(', ')}`,
    // Chuỗi tìm kiếm: tên, SĐT, mã booking, số phòng
    search: [c.customerName, c.customerPhone ?? '', ...c.bookings.map((b) => `${b.code ?? ''} ${b.roomId}`)]
      .join(' ')
      .toLowerCase(),
  }))

  return (
    <Modal
      title="Gộp vào group khác"
      open={open}
      onCancel={handleClose}
      onOk={handleConfirm}
      okText="Gộp"
      cancelText="Huỷ"
      okButtonProps={{ danger: true, disabled: !targetGroupId, loading: mergeMutation.isPending }}
      cancelButtonProps={{ disabled: mergeMutation.isPending }}
      maskClosable={!mergeMutation.isPending}
      destroyOnClose
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Alert
          type="warning"
          showIcon
          message={`Group hiện tại (${current.customerName}${current.bookingCodes.length ? ` · ${current.bookingCodes.join(', ')}` : ''}) sẽ được gộp VÀO group bạn chọn.`}
          description="Toàn bộ booking và tiền đã thu chuyển sang group đích. Group hiện tại bị xoá mềm. Thao tác này không tự hoàn tác được."
        />

        {isLoading && <Spin />}

        {isError && <Alert type="error" showIcon message="Không tải được danh sách group. Hãy thử lại." />}

        {!isLoading && !isError && candidates.length === 0 && (
          <Empty description="Không có group nào cùng nguồn, cùng phí kênh, cùng mã OTA và còn booking đang hoạt động." />
        )}

        {!isLoading && !isError && candidates.length > 0 && (
          <Select
            showSearch
            allowClear
            placeholder="Tìm theo tên khách, SĐT, mã booking hoặc số phòng"
            style={{ width: '100%' }}
            value={targetGroupId}
            onChange={(value: string | undefined) => setTargetGroupId(value ?? null)}
            options={options}
            filterOption={(input, option) => (option?.search ?? '').includes(input.toLowerCase())}
          />
        )}

        {target && preview && (
          <Descriptions bordered size="small" column={1} title="Sau khi gộp (dự kiến)">
            <Descriptions.Item label="Tổng hoá đơn">{formatVND(preview.grandTotal)}</Descriptions.Item>
            <Descriptions.Item label="Đã thu">{formatVND(preview.paid)}</Descriptions.Item>
            <Descriptions.Item label="Còn thu">
              <Text strong>{formatVND(preview.grandTotal - preview.paid)}</Text>
            </Descriptions.Item>
          </Descriptions>
        )}

        <Input.TextArea
          rows={2}
          maxLength={300}
          placeholder="Ghi chú (tuỳ chọn), vd: khách đặt 2 lần cho cùng chuyến"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </Space>
    </Modal>
  )
}
