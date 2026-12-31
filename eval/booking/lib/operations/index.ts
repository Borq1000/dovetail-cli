import {daysFrom} from './calendar.ts'
import {inventory,type Booking} from './inventory.ts'

export function summarize(stays:readonly {id:string}[], bookings:readonly Booking[], start:string, length:number) {
  const days = daysFrom(start,length)
  const rows = stays.map(s => inventory(s.id,bookings,days))
  const nights = rows.reduce((sum, row) => sum + row.nights, 0)
  const revenue = rows.reduce((sum, row) => sum + row.revenue, 0)
  const capacity = stays.length * days.length
  const occupancy = capacity === 0 ? 0 : Math.round(nights * 100 / capacity)
  const stayIds = new Set(stays.map(stay => stay.id))
  const windowDays = new Set(days)
  let arrivals = 0
  let departures = 0

  for (const booking of bookings) {
    if (!stayIds.has(booking.stayId)) continue
    if (windowDays.has(booking.checkIn)) arrivals++
    if (windowDays.has(booking.checkOut)) departures++
  }

  return {days,rows,nights,revenue,occupancy,arrivals,departures}
}
