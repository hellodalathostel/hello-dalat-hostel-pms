import { useMutation, useQueryClient } from '@tanstack/react-query'
import { supabase } from '@/api/supabase'
import { formatVND } from '@/features/bookings/components/bookingDetailShared'
import { useAppFeedback } from '@/shared/hooks/useAppFeedback'
import { useRefreshBookingData } from '@/shared/hooks/useRefreshBookingData'
import { normalizeError } from '@/shared/utils/normalizeError'

export interface MergeGroupsParams {
  targetGroupId: string
  sourceGroupId: string
  note?: string
}

// Kết quả trả về từ merge_groups_txn (json_build_object)
export interface MergeGroupsResponse {
  target_group_id: string
  source_group_id: string
  moved_bookings: number
  grand_total: number
  paid: number
  remaining: number
}

// Gộp group nguồn vào group đích qua RPC merge_groups_txn.
// Group nguồn bị xoá mềm; bookings, payment_history, document_logs... chuyển sang group đích.
export function useMergeGroups() {
  const queryClient = useQueryClient()
  const refreshBookingData = useRefreshBookingData()
  const { message } = useAppFeedback()

  return useMutation({
    mutationKey: ['merge-groups'],
    mutationFn: async ({ targetGroupId, sourceGroupId, note }: MergeGroupsParams) => {
      try {
        const { data, error } = await supabase.rpc('merge_groups_txn', {
          p_target_group_id: targetGroupId,
          p_source_group_id: sourceGroupId,
          p_note: note?.trim() ? note.trim() : null,
        })

        if (error) {
          throw error
        }

        return data as MergeGroupsResponse
      } catch (err) {
        throw normalizeError(err)
      }
    },
    onSuccess: async (result) => {
      // Drawer mở theo bookingId cache group_id cũ ở key này → phải xoá để không trỏ vào group đã xoá
      void queryClient.invalidateQueries({ queryKey: ['booking-group-id'] })
      await refreshBookingData()
      message.success(
        `Đã gộp ${result.moved_bookings} booking. Tổng ${formatVND(result.grand_total)} · đã thu ${formatVND(result.paid)} · còn thu ${formatVND(result.remaining)}`,
      )
    },
    onError: (err: Error) => {
      message.error(normalizeError(err).message)
    },
  })
}
