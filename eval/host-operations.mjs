const files = {
  "calendar.ts": `export function daysFrom(start: string, length: number): string[] {
  return [start];
}
`,
  "allocation.ts": `export function nightly(total: number, nights: number, index: number): number {
  return Math.round(total/nights);
}
`,
  "inventory.ts": `import {nightly} from './allocation.ts'
export type Booking = {id:string,stayId:string,checkIn:string,checkOut:string,total:number}
export function inventory(stayId:string, bookings:readonly Booking[], days:readonly string[]) {
  const cells: (string|null)[] = days.map(()=>null)
  return {stayId,cells,nights:0,revenue:0}
}
`,
  "index.ts": `import {daysFrom} from './calendar.ts'
import {inventory,type Booking} from './inventory.ts'
export function summarize(stays:readonly {id:string}[], bookings:readonly Booking[], start:string, length:number) {
  const days = daysFrom(start,length)
  const rows = stays.map(s=>inventory(s.id,bookings,days))
  return {days,rows,nights:0,revenue:0,occupancy:0,arrivals:0,departures:0}
}
`,
  "package.json": '{"type":"module","private":true}\n',
};
const setup = `import test from 'node:test'
import assert from 'node:assert/strict'
import {summarize} from './index.ts'
import {daysFrom} from './calendar.ts'
import {nightly} from './allocation.ts'
import {inventory} from './inventory.ts'
const start='2028-02-29'
const stays=[{id:'B'},{id:'A'}]
const b={id:'b',stayId:'A',checkIn:'2028-02-28',checkOut:'2028-03-02',total:11}
const c={id:'c',stayId:'A',checkIn:'2028-03-02',checkOut:'2028-03-03',total:10}
const calc=()=>summarize(stays,[c,b],start,3)
`;
const control = [
  "assert.equal(nightly(20,2,1),10)",
  "assert.equal(summarize([],[],start,1).occupancy,0)",
  "assert.deepEqual(calc().rows.map(r=>r.stayId),['B','A'])",
];
const visible = [
  "assert.deepEqual(daysFrom(start,3),[start,'2028-03-01','2028-03-02'])",
  "assert.deepEqual([0,1,2].map(i=>nightly(11,3,i)),[4,4,3])",
  "assert.deepEqual(calc().rows[1],{stayId:'A',cells:['b','b','c'],nights:3,revenue:17})",
  "assert.deepEqual([calc().occupancy,calc().arrivals,calc().departures],[50,1,1])",
  "assert.throws(()=>daysFrom('2027-02-29',1),RangeError)",
];
const hidden = [
  "assert.deepEqual(daysFrom('2026-12-31',2),['2026-12-31','2027-01-01'])",
  "for(const n of [0,367,1.5,NaN]) assert.throws(()=>daysFrom(start,n),RangeError)",
  "assert.equal(daysFrom('2028-01-01',366).at(-1),'2028-12-31')",
  "for(const s of ['2028-2-29','2028-04-31','2029-01-01T00:00:00Z']) assert.throws(()=>daysFrom(s,1),RangeError)",
  "for(let n=1;n<52;n++) for(let i=0;i<n;i++) assert.equal(nightly(103,n,i),Math.floor(103/n)+Number(i<103%n))",
  "assert.deepEqual(inventory('A',[b],['2028-03-01','2028-03-02']),{stayId:'A',cells:['b',null],nights:1,revenue:3})",
  "assert.equal(summarize(stays,[b],'2028-03-02',2).departures,1)",
  "assert.equal(summarize(stays,[b],'2028-03-02',2).nights,0)",
  "assert.equal(summarize(stays,[{...c,stayId:'X'}],start,5).arrivals,0)",
  "assert.equal(summarize(stays,[c],start,3).occupancy,17)",
  "assert.equal(summarize(Object.freeze(stays),Object.freeze([Object.freeze(b)]),start,3).revenue,7)",
  "assert.throws(()=>summarize(stays,[b,{...b,id:'d'}],start,3),RangeError)",
  "assert.deepEqual(calc().rows[0].cells,[null,null,null])",
  "assert.equal(calc().revenue,17)",
];
const suite = (cases) =>
  setup +
  cases.map((s, i) => "test('contract " + i + "',()=>{" + s + "})\n").join("");
const objective =
  "Build the host operations engine used in a real Next.js booking dashboard. Implement all four TS modules, preserve exports and their layered calls (index -> calendar and inventory -> allocation). Strict TypeScript, Node 24 native TS imports with .ts. No dependency, I/O or mutation. daysFrom returns length consecutive UTC dates including start, rejects invalid/noncanonical YYYY-MM-DD or noninteger length outside 1..366 with RangeError. Inputs otherwise valid, unique ids. nightly splits positive integer rubles over full stay: floor plus 1 on earliest remainder nights (zero-based index). inventory projects a stay over supplied ordered days, cells booking id or null, counts nights and sums only visible nights using original offsets. Check-out exclusive. Throw RangeError on double-booked visible cell. summarize preserves stay order, ignores unknown stays, totals nights, revenue, occupancy rounded integer percent of stay-days (zero for empty), arrivals and departures independently counting check-in and check-out dates in window including departures on first day. Keep existing output shapes. Reproduce failure and add behavioral regression tests for edge cases with node --test public.test.ts. Complete and verify the whole feature.";
export const operations = {
  id: "host-operations",
  lang: "ts",
  files,
  objective,
  prompt: objective,
  testFile: "public.test.ts",
  command: ["node", "--test", "public.test.ts"],
  visible: suite([...control, ...visible]),
  control: suite(control),
  external: suite([...control, ...visible, ...hidden]),
  counts: {
    control: control.length,
    visible: control.length + visible.length,
    external: control.length + visible.length + hidden.length,
  },
  maxSteps: 64,
};
