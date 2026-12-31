import {nightly} from './allocation.ts'

export type Booking = {id:string,stayId:string,checkIn:string,checkOut:string,total:number}

const DAY_MS = 24 * 60 * 60 * 1000

export function inventory(stayId:string, bookings:readonly Booking[], days:readonly string[]) {
  const cells: (string|null)[] = days.map(() => null)
  const dayTimes = days.map(day => Date.parse(`${day}T00:00:00.000Z`))
  let nights = 0
  let revenue = 0

  for (const booking of bookings) {
    if (booking.stayId !== stayId) continue
    const checkIn = Date.parse(`${booking.checkIn}T00:00:00.000Z`)
    const checkOut = Date.parse(`${booking.checkOut}T00:00:00.000Z`)
    const stayNights = (checkOut - checkIn) / DAY_MS

    dayTimes.forEach((day, index) => {
      const offset = (day - checkIn) / DAY_MS
      if (offset < 0 || offset >= stayNights) return
      if (cells[index] !== null) throw new RangeError('Double-booked visible cell')
      cells[index] = booking.id
      nights++
      revenue += nightly(booking.total, stayNights, offset)
    })
  }

  return {stayId,cells,nights,revenue}
}
