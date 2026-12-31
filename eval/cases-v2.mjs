// These definitions, reference patches and withheld cases live outside every
// task workspace. Fixtures are intentionally small enough for a fixed turn cap.
import { readFileSync } from "node:fs";
export const extended = [];
function fixture(
  id,
  lang,
  objective,
  files,
  repair,
  imports,
  controls,
  visible,
  hidden,
) {
  const py = lang === "py";
  const command = py
    ? ["python", "-m", "unittest"]
    : ["node", "--test", "public.test.ts"];
  const testFile = py ? "test_public.py" : "public.test.ts";
  const suite = (cases) =>
    py
      ? "import unittest\n" +
        imports +
        "\nclass TestContract(unittest.TestCase):\n" +
        cases
          .map(
            ([call, want], i) =>
              "    def test_" +
              i +
              "(self):\n        self.assertEqual(" +
              call +
              ", " +
              want +
              ")\n",
          )
          .join("\n")
      : "import test from 'node:test'\nimport assert from 'node:assert/strict'\n" +
        imports +
        "\n" +
        cases
          .map(
            ([call, want], i) =>
              "test('case " +
              i +
              "', async () => assert.deepStrictEqual(" +
              call +
              ", " +
              want +
              "))\n",
          )
          .join("");
  const prompt =
    objective +
    " Dependencies are installed in the isolated runtime. Preserve user edits and existing tests. Add a behavioral regression test to " +
    testFile +
    ". Run " +
    command.join(" ") +
    " before and after the patch and summarize the result.";
  extended.push({
    id,
    lang,
    objective,
    prompt,
    files: {
      ...files,
      ...(py ? {} : { "package.json": '{"type":"module","private":true}\n' }),
    },
    command,
    testFile,
    hidden: suite(hidden),
    control: suite(controls),
    visible: suite([...controls, ...visible]),
    external: suite([...controls, ...visible, ...hidden]),
    counts: {
      hidden: hidden.length,
      control: controls.length,
      visible: controls.length + visible.length,
      external: controls.length + visible.length + hidden.length,
    },
    reference: Object.fromEntries(
      Object.entries(repair).map(([name, replacement]) => [
        name,
        typeof replacement === "string"
          ? replacement
          : replacement(files[name]),
      ]),
    ),
  });
}

// Execute the same JS source as the booking app in the flat TS sandbox.
// The exhaustive oracle is loaded only by the controller.
const bookingSource = (file) =>
  readFileSync(new URL("./booking/" + file, import.meta.url), "utf8");
fixture(
  "ts-booking",
  "ts",
  "Fix overlaps in availability.ts. Stays occupy nights starting on check-in, excluding checkout. Dates are valid YYYY-MM-DD strings, each stay has positive length. Preserve the exported function and only change its body plus the required regression test.",
  { "availability.ts": bookingSource("evaluation/starter.mjs") },
  { "availability.ts": bookingSource("lib/availability.mjs") },
  "import { overlaps } from './availability.ts'",
  [
    ["overlaps('2027-01-02','2027-01-04','2027-01-01','2027-01-03')", "true"],
    ["overlaps('2027-01-04','2027-01-05','2027-01-01','2027-01-03')", "false"],
  ],
  [
    ["overlaps('2027-01-03','2027-01-04','2027-01-01','2027-01-03')", "false"],
    ["overlaps('2027-01-01','2027-01-08','2027-01-02','2027-01-04')", "true"],
  ],
  [],
);
const booking = extended.at(-1);
booking.hidden = bookingSource("evaluation/hidden.test.mjs")
  .replace("../lib/availability.mjs", "./availability.ts");
booking.external += "\n" + booking.hidden.replace(/^import .*$/gm, "");
booking.counts.hidden = 1;
booking.counts.external++;

fixture(
  "django-stay",
  "py",
  "Repair BookingForm validation. A valid stay is 1 through 30 nights inclusive. Range violations belong on check_out only, with code stay_range. Preserve field-level parsing errors, even if a date is missing.",
  {
    "booking.py": `from django import forms

class BookingForm(forms.Form):
    check_in = forms.DateField()
    check_out = forms.DateField()

    def clean(self):
        data = super().clean()
        start, end = data.get("check_in"), data.get("check_out")
        if start and end and (end-start).days < 0:
            raise forms.ValidationError("Invalid stay", code="stay_range")
        return data
`,
  },
  {
    "booking.py": (s) =>
      s
        .replace("(end-start).days < 0", "not 1 <= (end-start).days <= 30")
        .replace(
          'raise forms.ValidationError("Invalid stay", code="stay_range")',
          'self.add_error("check_out", forms.ValidationError("Invalid stay", code="stay_range"))',
        ),
  },
  `import django
from django.conf import settings
if not settings.configured:
    settings.configure(USE_I18N=False, SECRET_KEY="fixture")
    django.setup()
from booking import BookingForm

def validate(start,end):
    form = BookingForm({"check_in":start,"check_out":end})
    form.is_valid()
    return {name:[e.code for e in errors] for name,errors in form.errors.as_data().items()}
`,
  [
    ["validate('2024-01-03','2024-01-04')", "{}"],
    ["validate('invalid','2024-01-02')", "{'check_in':['invalid']}"],
  ],
  [["validate('2024-01-03','2024-01-03')", "{'check_out':['stay_range']}"]],
  [
    ["validate('2024-02-01','2024-03-02')", "{}"],
    ["validate('2024-02-01','2024-03-03')", "{'check_out':['stay_range']}"],
    ["validate('2025-01-01','2024-12-29')", "{'check_out':['stay_range']}"],
    [
      "validate('','invalid')",
      "{'check_in':['required'],'check_out':['invalid']}",
    ],
  ],
);

fixture(
  "react-chips",
  "ts",
  "Repair selection and accessible props in React FilterChip. Preserve strict identity between number and string ids. Numeric zero is selectable. A disabled chip stays selected if matched. No selection when selectedId is null. Keep rendering plain text labels without injecting HTML.",
  {
    "chip.ts": `import {createElement as h} from 'react'
export function FilterChip({id,label,selectedId,disabled=false}) {
 const selected=!!selectedId && String(id)===String(selectedId) && !disabled
 return h('button',{type:'button',disabled,'aria-pressed':selected},label)
}
`,
  },
  {
    "chip.ts": (s) =>
      s.replace(
        /const selected=.*/,
        "const selected=selectedId!==null && id===selectedId",
      ),
  },
  `import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {FilterChip} from './chip.ts'
function observation(id,selectedId,disabled=false,label="New") {
 const html=renderToStaticMarkup(createElement(FilterChip,{id,selectedId,disabled,label}))
 return [/aria-pressed="true"/.test(html),/ disabled=""/.test(html),/type="button"/.test(html),html.includes('<em>')]
}`,
  [
    ["observation(1,1)", "[true,false,true,false]"],
    ["observation(1,null)", "[false,false,true,false]"],
  ],
  [["observation(0,0)", "[true,false,true,false]"]],
  [
    ["observation('0',0)", "[false,false,true,false]"],
    ["observation(1,'1')", "[false,false,true,false]"],
    ["observation('only','only',true,'<em>X</em>')", "[true,true,true,false]"],
  ],
);

fixture(
  "next-filters",
  "ts",
  "Repair Next.js GET route and generated link in route.ts and links.ts. Strip outer whitespace, remove empty tags, deduplicate case-sensitively preserving order. Keep repeated tag query parameters in the link. Return path /search without a dangling ? when all tags are empty. GET must use NextResponse.json and the normalized array. Share normalization between modules.",
  {
    "route.ts": `import {NextResponse} from 'next/server.js'
export function GET(request){
  const first=request.nextUrl.searchParams.get("tag")
  return NextResponse.json({tags:first?[first]:[]})
}
`,
    "links.ts": `export function link(tags:string[]){
  return "/search?tag="+tags.join(",")
}
`,
  },
  {
    "route.ts": `import {NextResponse} from 'next/server.js'
import {normalize} from './links.ts'
export function GET(request){
  return NextResponse.json({tags:normalize(request.nextUrl.searchParams.getAll("tag"))})
}
`,
    "links.ts": `export function normalize(tags:string[]){
 return [...new Set(tags.map(s=>s.trim()).filter(Boolean))]
}
export function link(tags:string[]){
 const q=new URLSearchParams()
 for(const tag of normalize(tags))q.append("tag",tag)
 return "/search"+(q.size?"?"+q.toString():"")
}
`,
  },
  `import {NextRequest,NextResponse} from 'next/server.js'
import {GET} from './route.ts'
import {link} from './links.ts'
async function load(path) {
 const res=await GET(new NextRequest(new URL(path,'https://example.invalid')))
 assert.equal(res instanceof NextResponse,true)
 assert.equal(res.status,200)
 return (await res.json()).tags
}`,
  [
    ["await load('/search?tag=A')", "['A']"],
    ["link(['A'])", "'/search?tag=A'"],
  ],
  [
    ["await load('/search?tag=x&tag=y&tag=x')", "['x','y']"],
    ["link(['x','y'])", "'/search?tag=x&tag=y'"],
  ],
  [
    [
      "await load('/search?tag=%20&tag=cat&tag=CAT&tag=cat&tag=%20dog%20')",
      "['cat','CAT','dog']",
    ],
    ["link([' ',''])", "'/search'"],
    [
      "await load(link(['a&b','x y','&','🌱','a&b']))",
      "['a&b','x y','&','🌱']",
    ],
  ],
);

fixture(
  "sql-ledger",
  "py",
  "Fix the SQLite query in ledger.sql. Return (account_id, billed_cents, paid_cents) for every account in ascending ID order. Count every issued invoice and settled payment once, even with repeated equal amounts. Ignore cancelled or pending entries. Return zero for missing totals. Never modify data or report.py.",
  {
    "report.py": `from pathlib import Path
def report(db):
    query=Path("ledger.sql").read_text(encoding="utf-8")
    return db.execute(query).fetchall()
`,
    "ledger.sql": `SELECT a.id, coalesce(sum(i.cents),0), coalesce(sum(p.cents),0)
FROM accounts a
LEFT JOIN invoices i ON i.account=a.id AND i.state='issued'
LEFT JOIN payments p ON p.account=a.id AND p.state='settled'
GROUP BY a.id ORDER BY a.id;
`,
  },
  {
    "ledger.sql": `SELECT a.id,
coalesce((SELECT sum(cents) FROM invoices WHERE account=a.id AND state='issued'),0),
coalesce((SELECT sum(cents) FROM payments WHERE account=a.id AND state='settled'),0)
FROM accounts a ORDER BY a.id;
`,
  },
  `import sqlite3
from report import report
def rows(invoices,payments):
    db=sqlite3.connect(":memory:")
    try:
        db.executescript("create table accounts(id integer primary key);insert into accounts values(3),(1);create table invoices(account,cents,state);create table payments(account,cents,state);")
        db.executemany("insert into invoices values(?,?,?)",invoices)
        db.executemany("insert into payments values(?,?,?)",payments)
        db.execute("pragma query_only=ON")
        return report(db)
    finally:
        db.close()
`,
  [
    ["rows([],[])", "[(1,0,0),(3,0,0)]"],
    ["rows([(3,88,'issued')],[(1,55,'settled')])", "[(1,0,55),(3,88,0)]"],
  ],
  [
    [
      "rows([(1,30,'issued'),(1,50,'issued')],[(1,20,'settled')])",
      "[(1,80,20),(3,0,0)]",
    ],
  ],
  [
    ["rows([(3,7,'issued')]*2,[(3,9,'settled')]*3)", "[(1,0,0),(3,14,27)]"],
    [
      "rows([(1,2,'cancelled'),(1,1,'issued')],[(1,4,'pending'),(1,8,'settled')])",
      "[(1,1,8),(3,0,0)]",
    ],
  ],
);

// Extracted from 91d0886 src/core/index.ts. The real exported runner used this
// helper to permit a false completion when no specific checks were configured.
fixture(
  "ts-dovetail-completion",
  "ts",
  "Repair Dovetail missingChecks. No acceptable contract exists when acceptanceChecks is empty or only '*'. In that case include 'human:confirm objective' as a missing item. Ignore '*' if another explicit criterion exists. With no fresh checks keep the '*' missing flag. Preserve the existing failure, stale and human checks.",
  {
    "verification.ts": `type Goal={acceptanceChecks:string[],doneEvidence:{command:string,exitCode:number,stale?:boolean,revision:string}[]}
export function missingChecks(goal: Goal) {
  const latest = new Map(
    goal.doneEvidence.filter((c) => !c.stale).map((c) => [c.command, c]),
  );
  const required = new Set(goal.acceptanceChecks);
  if (!latest.size) required.add("*");
  else required.delete("*");
  for (const [command, check] of latest) {
    if (
      check.exitCode === 0 &&
      check.revision &&
      command &&
      !command.startsWith("human:")
    )
      required.delete(command);
    else required.add(command);
  }
  return [...required];
}
`,
  },
  {
    "verification.ts": (s) =>
      s.replace(
        "  if (!latest.size)",
        '  required.delete("*");\n  if (!required.size) required.add("human:confirm objective");\n  if (!latest.size)',
      ),
  },
  `import {missingChecks} from './verification.ts'
function missing(acceptanceChecks:string[], command='smoke',exitCode=0,stale=false){
  return missingChecks({acceptanceChecks,doneEvidence:[{command,exitCode,stale,revision:"ok"}]}).sort()
}`,
  [
    ["missing(['smoke'])", "[]"],
    ["missing(['lint'])", "['lint']"],
  ],
  [["missing([])", "['human:confirm objective']"]],
  [
    ["missing(['*'])", "['human:confirm objective']"],
    ["missing(['*','smoke'])", "[]"],
    ["missing(['human:inspect'],'human:inspect')", "['human:inspect']"],
    ["missing([], 'smoke', 0, true)", "['*','human:confirm objective']"],
    ["missing(['smoke'],'smoke',2)", "['smoke']"],
  ],
);
