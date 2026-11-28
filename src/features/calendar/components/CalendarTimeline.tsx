import { ClockCircleOutlined, LockOutlined, PlusOutlined } from '@ant-design/icons'
import { Button, Card, Tooltip, Typography } from 'antd'
import dayjs from 'dayjs'
import type { JSX, PointerEvent as ReactPointerEvent } from 'react'
import { useCallback, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CalendarEvent, RoomRow } from '@/types/calendar'
import { computeCalendarBlockLayout } from '@/features/calendar/utils/calendarBlockLayout'
import { useHolidayMap } from '@/features/calendar/hooks/useHolidays'
import { HousekeepingBadge } from './HousekeepingBadge'

interface CalendarTimelineProps {
  dates: string[]
  rooms: RoomRow[]
  onBookingClick?: (event: CalendarEvent) => void
}

// Độ rộng cố định mỗi cột ngày (px) — phải khớp với CSS grid-template-columns
const DAY_COLUMN_WIDTH = 92
const ROOM_COLUMN_WIDTH = 116
const ROW_HEIGHT = 64

function formatHeaderDate(date: string): string {
  return dayjs(date).format('DD/MM')
}

function formatWeekday(date: string): string {
  return dayjs(date).format('ddd')
}

function formatEventTime(dateTime: string | null): string {
  if (!dateTime) {
    return '--:--'
  }

  return dayjs(dateTime).format('HH:mm')
}

function isToday(date: string): boolean {
  return dayjs(date).isSame(dayjs(), 'day')
}

function isWeekend(date: string): boolean {
  const day = dayjs(date).day() // 0 = Chủ Nhật, 6 = Thứ 7
  return day === 0 || day === 6
}

function useDragScroll() {
  const wrapperRef = useRef<HTMLDivElement | null>(null)
  const dragState = useRef({
    active: false,
    moved: false,
    startX: 0,
    startTime: 0,
    scrollLeft: 0,
  })
  const [isDragging, setIsDragging] = useState(false)

  const DRAG_THRESHOLD = 8
  const DRAG_TIME_THRESHOLD_MS = 100

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const element = wrapperRef.current
    if (!element) {
      return
    }

    if (event.pointerType === 'mouse' && event.button !== 0) {
      return
    }

    dragState.current = {
      active: true,
      moved: false,
      startX: event.clientX,
      startTime: performance.now(),
      scrollLeft: element.scrollLeft,
    }
  }, [])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragState.current.active) {
      return
    }

    const element = wrapperRef.current
    if (!element) {
      return
    }

    const deltaX = event.clientX - dragState.current.startX
    const elapsed = performance.now() - dragState.current.startTime

    // Chỉ coi là kéo khi vượt cả ngưỡng khoảng cách LẪN ngưỡng thời gian —
    // click chuột thật luôn rất nhanh (<100ms), kéo cố ý để cuộn luôn chậm hơn.
    if (
      !dragState.current.moved &&
      Math.abs(deltaX) > DRAG_THRESHOLD &&
      elapsed > DRAG_TIME_THRESHOLD_MS
    ) {
      dragState.current.moved = true
      setIsDragging(true)
      element.classList.add('calendar-table-wrapper--dragging')
      // Chỉ capture khi đã thật sự kéo — capture ngay từ pointerdown khiến
      // click chuột bị retarget về wrapper, .cal-block / ô trống không nhận onClick.
      try {
        element.setPointerCapture(event.pointerId)
      } catch {
        // pointer có thể đã kết thúc trước khi kịp capture
      }
    }

    if (dragState.current.moved) {
      element.scrollLeft = dragState.current.scrollLeft - deltaX
    }
  }, [])

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const element = wrapperRef.current
    dragState.current.active = false
    dragState.current.moved = false
    element?.classList.remove('calendar-table-wrapper--dragging')

    if (element?.hasPointerCapture(event.pointerId)) {
      try {
        element.releasePointerCapture(event.pointerId)
      } catch {
        // pointer có thể đã bị release
      }
    }

    requestAnimationFrame(() => setIsDragging(false))
  }, [])

  return { wrapperRef, isDragging, onPointerDown, onPointerMove, onPointerUp }
}

// Timeline hiển thị theo ma trận phòng-ngày. Mỗi phòng là 1 row CSS Grid với
// position: relative; các block booking/block render bằng absolute div,
// vị trí tính bằng computeCalendarBlockLayout (% left/width theo numDays).
// Ô vacant render bằng grid nền (z-index thấp) để vẫn bấm-để-add được.
export function CalendarTimeline({ dates, rooms, onBookingClick }: CalendarTimelineProps): JSX.Element {
  const navigate = useNavigate()
  const { wrapperRef, isDragging, onPointerDown, onPointerMove, onPointerUp } = useDragScroll()
  const holidayMap = useHolidayMap()

  const numDays = dates.length
  const gridWidth = ROOM_COLUMN_WIDTH + numDays * DAY_COLUMN_WIDTH
  const gridTemplateColumns = `${ROOM_COLUMN_WIDTH}px repeat(${numDays}, ${DAY_COLUMN_WIDTH}px)`

  const buildVacantEvent = (roomId: string, date: string): CalendarEvent => ({
    room_id: roomId,
    room_name: null,
    date,
    booking_id: null,
    code: null,
    block_id: null,
    entry_type: null,
    group_id: null,
    status: null,
    is_blocked: false,
    guest_name: null,
    guest_phone: null,
    booking_note: null,
    check_in: date,
    check_out: date,
    checkin_at: null,
    checkout_at: null,
    grand_total: null,
    block_reason: null,
    has_early_check_in: false,
    has_late_check_out: false,
  })

  const handleCellClick = (roomId: string, date: string) => {
    if (isDragging || !onBookingClick) {
      return
    }

    onBookingClick(buildVacantEvent(roomId, date))
  }

  return (
    <Card className="calendar-shell" styles={{ body: { padding: 0 } }}>
      <div
        ref={wrapperRef}
        className="calendar-grid-wrapper"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <div className="calendar-grid" style={{ width: gridWidth, gridTemplateColumns }}>
          {/* Header row */}
          <div className="calendar-grid-cell calendar-room-header">Phòng</div>
          {dates.map((date) => {
            const holiday = holidayMap.get(date)
            const headerClass = [
              'calendar-grid-cell',
              'calendar-date-header',
              isToday(date) ? 'calendar-date-header--today' : '',
              !holiday && isWeekend(date) ? 'calendar-date-header--weekend' : '',
              holiday ? 'calendar-date-header--holiday' : '',
            ]
              .filter(Boolean)
              .join(' ')

            const headerContent = (
              <div key={date} className={headerClass}>
                <div>{formatHeaderDate(date)}</div>
                <Typography.Text type="secondary">{formatWeekday(date)}</Typography.Text>
              </div>
            )

            // Có ngày lễ — bọc Tooltip hiện tên lễ khi hover
            return holiday ? (
              <Tooltip key={date} title={holiday.name}>
                {headerContent}
              </Tooltip>
            ) : (
              headerContent
            )
          })}

          {/* Room rows */}
          {rooms.map((room) => (
            <div
              key={room.room_id}
              className="calendar-room-row"
              style={{ height: ROW_HEIGHT, gridColumn: `1 / ${numDays + 2}` }}
            >
              {/* Cột phòng — sticky bên trái */}
              <div className="calendar-room-cell" style={{ width: ROOM_COLUMN_WIDTH }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <span className="calendar-room-name">{room.room_id}</span>
                  <HousekeepingBadge
                    roomId={room.room_id}
                    status={room.housekeeping_status}
                    note={room.housekeeping_note}
                  />
                </div>
              </div>

              {/* Nền vacant — luôn render đủ numDays ô để bấm-add, block sẽ phủ lên trên */}
              <div
                className="calendar-vacant-layer"
                style={{ left: ROOM_COLUMN_WIDTH, width: numDays * DAY_COLUMN_WIDTH }}
              >
                {dates.map((date) => {
                  const holiday = holidayMap.get(date)
                  const vacantClass = [
                    'calendar-vacant-cell',
                    isToday(date) ? 'calendar-vacant-cell--today' : '',
                    !holiday && isWeekend(date) ? 'calendar-vacant-cell--weekend' : '',
                    holiday ? 'calendar-vacant-cell--holiday' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')

                  return (
                    <div
                      key={date}
                      className={vacantClass}
                      style={{ width: DAY_COLUMN_WIDTH }}
                      onClick={() => handleCellClick(room.room_id, date)}
                    >
                      <Button
                        type="default"
                        size="small"
                        icon={<PlusOutlined />}
                        className="calendar-add-button"
                        onClick={(event) => {
                          event.stopPropagation()

                          if (isDragging) {
                            return
                          }

                          navigate(`/new-booking?roomId=${room.room_id}&checkIn=${date}`)
                        }}
                      >
                        Add
                      </Button>
                    </div>
                  )
                })}
              </div>

              {/* Block layer — absolute positioned theo % */}
              <div
                className="calendar-block-layer"
                style={{ left: ROOM_COLUMN_WIDTH, width: numDays * DAY_COLUMN_WIDTH }}
              >
                {room.blocks
                  .filter((block) => block.variant !== 'cancelled')
                  .map((block) => {
                  const layout = computeCalendarBlockLayout(block.rawStart, block.rawEnd, numDays)
                  if (!layout) {
                    return null
                  }

                  const { event, variant, shortLabel } = block
                  const hasEarlyLate = event.has_early_check_in || event.has_late_check_out
                  const blockClassName = `cal-block cal-block--${variant}${
                    hasEarlyLate ? ' cal-block--early-late' : ''
                  }`

                  if (variant === 'blocked') {
                    return (
                      <div
                        key={`${room.room_id}-${block.rawStart}`}
                        className={blockClassName}
                        style={{ left: `${layout.leftPct}%`, width: `${layout.widthPct}%` }}
                        onClick={() => {
                          if (!isDragging && onBookingClick) {
                            onBookingClick(event)
                          }
                        }}
                      >
                        <Tooltip title={event.block_reason ?? 'Phòng đang bị khóa'}>
                          <div className="cal-block__content cal-block__content--blocked">
                            <LockOutlined />
                            <span>{event.block_reason ?? 'Blocked'}</span>
                          </div>
                        </Tooltip>
                      </div>
                    )
                  }

                  return (
                    <div
                      key={`${room.room_id}-${block.rawStart}`}
                      className={blockClassName}
                      style={{ left: `${layout.leftPct}%`, width: `${layout.widthPct}%` }}
                      onClick={() => {
                        if (!isDragging && onBookingClick) {
                          onBookingClick(event)
                        }
                      }}
                    >
                      <Tooltip
                        title={
                          <div>
                            <div>{event.guest_name ?? 'Khách chưa xác định'}</div>
                            <div>Mã: {event.code ?? '—'}</div>
                            {event.booking_note && <div>Ghi chú: {event.booking_note}</div>}
                            <div>Check-in: {formatEventTime(event.checkin_at)}</div>
                            <div>Check-out: {formatEventTime(event.checkout_at)}</div>
                          </div>
                        }
                      >
                        <div className="cal-block__content">
                          <span className="cal-block__title">{shortLabel}</span>
                          {event.booking_note && (
                            <Typography.Text className="cal-block__meta" title={event.booking_note}>
                              {event.booking_note}
                            </Typography.Text>
                          )}
                        </div>
                      </Tooltip>
                      {(event.has_early_check_in || event.has_late_check_out) && (
                        <Tooltip
                          title={
                            event.has_early_check_in && event.has_late_check_out
                              ? 'Nhận sớm & Trả muộn'
                              : event.has_early_check_in
                                ? 'Nhận sớm'
                                : 'Trả muộn'
                          }
                        >
                          <ClockCircleOutlined
                            style={{
                              position: 'absolute',
                              top: 2,
                              right: 4,
                              fontSize: 11,
                              opacity: 0.9,
                            }}
                          />
                        </Tooltip>
                      )}
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </Card>
  )
}
