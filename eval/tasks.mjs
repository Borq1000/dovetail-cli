// Hidden cases and regression controls never go into the worktree.
export const tasks = [];
function fixture(id, objective, files, setup, regression, failing, hidden) {
  const lang = id.slice(0, 2);
  const names = {
    py: "test_public.py",
    ts: "public.test.ts",
    go: "public_test.go",
  };
  const commands = {
    py: ["python", "-m", "unittest"],
    ts: ["node", "--test", "public.test.ts"],
    go: ["go", "test", "./..."],
  };
  const tests = (cases) => {
    switch (lang) {
      case "py":
        return (
          "import unittest\n" +
          setup +
          "\n\nclass TestContract(unittest.TestCase):\n" +
          cases
            .map(
              ([actual, expected], i) =>
                "    def test_case_" +
                i +
                "(self):\n        self.assertEqual(" +
                actual +
                ", " +
                expected +
                ")\n",
            )
            .join("\n")
        );
      case "ts":
        return (
          "import assert from 'node:assert/strict'\nimport test from 'node:test'\n" +
          setup +
          "\n" +
          cases
            .map(
              ([actual, expected], i) =>
                "test('case " +
                i +
                "', () => assert.deepStrictEqual(" +
                actual +
                ", " +
                expected +
                "))\n",
            )
            .join("")
        );
      case "go":
        return (
          'package shop\n\nimport (\n "testing"\n "reflect"\n)\n\n' +
          cases
            .map(
              ([actual, expected], i) =>
                "func TestCase" +
                i +
                "(t *testing.T) {\n if got := " +
                actual +
                "; !reflect.DeepEqual(got, " +
                expected +
                ') { t.Fatalf("unexpected result %v", got) }\n}\n',
            )
            .join("")
        );
    }
  };
  if (lang === "go") files["go.mod"] = "module example.test/shop\n\ngo 1.21\n";
  if (lang === "ts")
    files["package.json"] = '{"type":"module","private":true}\n';
  const command = commands[lang];
  const prompt =
    objective +
    " Preserve public APIs and user edits. Add a regression test. Run " +
    command.join(" ") +
    " before and after the patch and report what changed.";
  tasks.push({
    id,
    lang,
    objective,
    prompt,
    files,
    command,
    testFile: names[lang],
    counts: {
      visible: regression.length + failing.length,
      control: regression.length,
      external: regression.length + failing.length + hidden.length,
    },
    control: tests(regression),
    visible: tests([...regression, ...failing]),
    external: tests([...regression, ...failing, ...hidden]),
  });
}
fixture(
  "py-import",
  "Make import_orders idempotent by order ID. Keep the first record and preserve order without mutating existing rows.",
  {
    "orders.py":
      "def import_orders(current, incoming):\n    known = {row[0] for row in current}\n    return current + [row for row in incoming if row[0] not in known]\n",
  },
  "from orders import import_orders",
  [["import_orders([(1, 2)], [(1, 3)])", "[(1, 2)]"]],
  [["import_orders([], [(2, 4), (2, 9)])", "[(2, 4)]"]],
  [
    [
      "import_orders([(3, 5)], [(0, 3), (3, 2), (0, 1), (2, 0)])",
      "[(3, 5), (0, 3), (2, 0)]",
    ],
    ["import_orders([], [])", "[]"],
  ],
);
fixture(
  "py-pricing",
  "Both invoice and refund amounts must use one shared cents function with exact decimal rounding, ties away from zero. Inputs are decimal strings.",
  {
    "invoice.py": "def charge(price):\n    return round(float(price) * 100)\n",
    "refund.py": "def credit(price):\n    return -int(float(price) * 100)\n",
  },
  "from invoice import charge\nfrom refund import credit",
  [
    ['charge("1.45")', "145"],
    ['credit("4")', "-400"],
  ],
  [
    ['charge("1.005")', "101"],
    ['credit("0.019")', "-2"],
  ],
  [
    ['charge("-3.025")', "-303"],
    ['credit("12.355")', "-1236"],
    ['charge("100000000000000.005")', "10000000000000001"],
  ],
);
fixture(
  "py-batch",
  "Refactor chunks to consume arbitrary iterables once and return a list of non-empty batches. A nonpositive size raises ValueError.",
  {
    "jobs.py":
      "def chunks(items, size):\n    return [items[i:i + size] for i in range(0, len(items), size)]\n",
  },
  "from jobs import chunks\n\ndef invalid(n):\n    try:\n        chunks([], n)\n    except ValueError:\n        return True\n    return False",
  [["chunks([1, 2], 2)", "[[1, 2]]"]],
  [
    ["invalid(-1)", "True"],
    ["chunks(iter([1, 2, 3]), 2)", "[[1, 2], [3]]"],
  ],
  [
    ["chunks(iter([]), 3)", "[]"],
    ["invalid(0)", "True"],
    ["chunks((i for i in range(4)), 2)", "[[0, 1], [2, 3]]"],
  ],
);
fixture(
  "py-cache",
  "Fix expiration at the exact deadline. None denotes no expiration and a zero TTL expires immediately.",
  {
    "cache.py":
      "def valid(saved, ttl, now):\n    if not ttl:\n        return True\n    return now <= saved + ttl\n",
  },
  "from cache import valid",
  [
    ["valid(2, 5, 6)", "True"],
    ["valid(2, 1, 4)", "False"],
  ],
  [["valid(1, 2, 3)", "False"]],
  [
    ["valid(0, 0, 0)", "False"],
    ["valid(0, None, 100)", "True"],
    ["valid(1, 0.5, 1.5)", "False"],
  ],
);
fixture(
  "ts-label",
  "Limit a display name to N grapheme clusters, including combining marks, flags and joined emoji. N <= 0 yields an empty label.",
  {
    "label.ts":
      "export function label(name: string, n: number): string {\n  return name.slice(0,n)\n}\n",
  },
  "import { label } from './label.ts'",
  [['label("Store",2)', '"St"']],
  [['label("🚲xy",1)', '"🚲"']],
  [
    ['label("🇮🇹ab",1)', '"🇮🇹"'],
    ['label("é!",1)', '"é"'],
    ['label("hi",-1)', '""'],
    ['label("👩‍💻x",1)', '"👩‍💻"'],
  ],
);
fixture(
  "ts-stock",
  "Both checkout and shipping must honor zero inventory, fallback only on null or undefined, and share the same default resolver.",
  {
    "cart.ts": "export const cartCount = (n?: number | null) => n || 1\n",
    "shipping.ts":
      "export const parcels = (n?: number | null) => Math.ceil((n || 1) / 5)\n",
  },
  "import { cartCount } from './cart.ts'\nimport { parcels } from './shipping.ts'",
  [
    ["cartCount()", "1"],
    ["parcels(7)", "2"],
  ],
  [
    ["cartCount(0)", "0"],
    ["parcels(0)", "0"],
  ],
  [
    ["parcels(null)", "1"],
    ["cartCount(null)", "1"],
    ["parcels(10)", "2"],
    ["cartCount(9)", "9"],
  ],
);
fixture(
  "ts-sort",
  "Refactor the ranking API to be immutable. Descending numeric scores, stable order for ties. Never mutate input.",
  {
    "rank.ts":
      "export function rank(rows: number[]): number[] {\n  return rows.sort().reverse()\n}\n",
  },
  "import { rank } from './rank.ts'\nfunction retained(){const xs=[1,3]; rank(xs); return xs}",
  [["rank([1,2])", "[2,1]"]],
  [["rank([9,100])", "[100,9]"]],
  [
    ["retained()", "[1,3]"],
    ["rank([0,-3,1,-1,1])", "[1,1,0,-1,-3]"],
    ["rank([])", "[]"],
  ],
);
fixture(
  "ts-pager",
  "Return an array of page offsets strictly below the total count, starting with 0. Positive size. Empty input has no pages.",
  {
    "pages.ts":
      "export function offsets(total: number, size: number) {\n  const result: number[]=[]\n  for(let i=0; i<=total; i+=size) result.push(i)\n  return result\n}\n",
  },
  "import { offsets } from './pages.ts'",
  [["offsets(3,2)", "[0,2]"]],
  [["offsets(4,2)", "[0,2]"]],
  [
    ["offsets(0,5)", "[]"],
    ["offsets(1,1)", "[0]"],
    ["offsets(10,3)", "[0,3,6,9]"],
  ],
);
fixture(
  "go-prefix",
  "Shorten UTF-8 product labels by Unicode code points, never bytes. Non-positive limit returns the empty string.",
  {
    "catalog.go":
      "package shop\n\nfunc Short(name string, n int) string {\n if len(name) <= n { return name }\n return name[:n]\n}\n",
  },
  "",
  [['Short("xyz",2)', '"xy"']],
  [['Short("март",2)', '"ма"']],
  [
    ['Short("🚲!",1)', '"🚲"'],
    ['Short("a",-1)', '""'],
    ['Short("猫",5)', '"猫"'],
  ],
);
fixture(
  "go-tax",
  "Share a tax helper between quote and receipt. Sales tax is 7.5 percent of nonnegative cents rounded to nearest cent, ties up, without floating point.",
  {
    "quote.go":
      "package shop\n\nfunc Quote(cents int) int { return cents + cents*75/1000 }\n",
    "receipt.go":
      "package shop\n\nfunc TaxLine(cents int) int { return cents*7/100 }\n",
  },
  "",
  [
    ["Quote(1000)", "1075"],
    ["TaxLine(0)", "0"],
  ],
  [
    ["Quote(20)", "22"],
    ["TaxLine(1000)", "75"],
  ],
  [
    ["Quote(60)", "65"],
    ["TaxLine(60)", "5"],
    ["TaxLine(7)", "1"],
    ["Quote(1)", "1"],
  ],
);
fixture(
  "go-filter",
  "Refactor Active to return a fresh non-nil slice of strictly positive integers. Keep order. Never mutate or alias input.",
  {
    "filter.go":
      "package shop\n\nfunc Active(ids []int) []int {\n out := ids[:0]\n for _,id := range ids { if id > 0 {out=append(out,id)} }\n return out\n}\n",
  },
  "",
  [["Active([]int{1,0,2})", "[]int{1,2}"]],
  [["func() int { a:=[]int{0,2}; Active(a); return a[0] }()", "0"]],
  [
    ["Active(nil)", "[]int{}"],
    ["func() int { a:=[]int{1}; Active(a)[0]=9; return a[0] }()", "1"],
    ["Active([]int{-2,3,2})", "[]int{3,2}"],
  ],
);
fixture(
  "go-shifts",
  "Detect overlap of nonempty half-open shift intervals [start,end). Invalid or empty intervals never overlap. Preserve symmetry.",
  {
    "shifts.go":
      "package shop\n\nfunc Overlap(a,b,c,d int) bool { return a <= d && c <= b }\n",
  },
  "",
  [
    ["Overlap(0,5,4,8)", "true"],
    ["Overlap(1,2,4,5)", "false"],
  ],
  [["Overlap(0,2,2,3)", "false"]],
  [
    ["Overlap(0,5,3,3)", "false"],
    ["Overlap(3,1,0,5)", "false"],
    ["Overlap(-2,4,-3,1)", "true"],
  ],
);

// Regression extracted from Dovetail 23d196c processCommand. Keep it
// separate from the 12-task benchmark, including its out-of-tree oracle.
fixture(
  "ts-dovetail",
  "Repair Dovetail's direct argv tokenizer. Preserve Windows backslashes. Support single and double quotes, adjacent quoted and unquoted text, empty quoted arguments and whitespace separators. Reject unmatched quotes and a missing executable by throwing. Never evaluate shell syntax.",
  {
    "argv.ts":
      "export function parseCommand(arg:string){\n const words=(arg||'npm test').match(/(?:[^\\s\"]+|\"[^\"]*\")+/g)?.map(x=>x.replace(/^\"|\"$/g,''))||[]\n if(!words.length)throw Error('Command required')\n return words\n}\n",
  },
  "import {parseCommand} from './argv.ts'\nfunction rejects(s:string){try{parseCommand(s);return false}catch{return true}}",
  [
    ["parseCommand('node --test')", "['node','--test']"],
    ["parseCommand('node \"x y\"')", "['node','x y']"],
  ],
  [
    ["rejects('node \"broken')", "true"],
    ["parseCommand(\"node 'a b'\")", "['node','a b']"],
  ],
  [
    [
      'parseCommand(\'"C:\\\\Code Dir\\\\node.exe" a" b" ""\')',
      "['C:\\\\Code Dir\\\\node.exe','a b','']",
    ],
    ["rejects('')", "true"],
    ['rejects("node \'broken")', "true"],
    ["parseCommand('cmd $(echo) $USER')", "['cmd','$(echo)','$USER']"],
    ["rejects('\"\" ignored')", "true"],
  ],
);
export const dogfood = tasks.pop();
