// The immutable source order in 91d0886 assigns permanent identifiers.
import { readFileSync,writeFileSync,readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const source=readFileSync("FEATURE_MATRIX.md","utf8").replaceAll("\r","");
const hash=createHash("sha256").update(source).digest("hex");
const proof=JSON.parse(readFileSync("docs/iteration2.json","utf8"));
assert.equal(hash,proof.baselineSHA256,"Use the immutable FEATURE_MATRIX.md at 91d0886");
const contracts=[
 [15,"Runtime"],
 [40,"Team UI"],
 [74,"Policy"],
 [97,"Models"],
 [119,"MCP"],
 [132,"Browser"],
 [155,"Extensions"],
 [179,"Tools"],
 [191,"Intelligence"],
 [208,"Memory"],
 [214,"Project"],
 [228,"Session"],
 [251,"Goal"],
 [274,"Usage"],
 [290,"Terminal"],
 [309,"Platform"]
];
for(const path of readdirSync("docs").filter(p=>/^v2-.+-results\.json$/.test(p)).sort()){
 const cells=JSON.parse(readFileSync("docs/"+path,"utf8"));
 for(const [id,value] of Object.entries(cells)){
  assert(!Object.hasOwn(proof.changes,id),"duplicate "+id+" in "+path);
  proof.changes[id]=value;
 }
}
const checks = new Map();
for (const path of readdirSync("docs").filter(p=>/^criteria-\d{3}\.json$/.test(p)).sort()) {
  const criteria = JSON.parse(readFileSync("docs/"+path,"utf8"));
  for (const [id, check] of Object.entries(criteria)) {
    assert(!checks.has(id), "duplicate acceptance criterion "+id);
    assert(typeof check === "string" && check.length >= 90 && !/[\n\r|]/.test(check), id);
    checks.set(id,check);
  }
}
assert.equal(checks.size,309);
assert.equal(new Set(checks.values()).size,309);
const rows=[],counts={},rechecked={};
const escape=x=>x.replace(/(?<!\\)\|/g,"\\|").replaceAll("\n"," ");

for(const [line,text] of source.split("\n").entries()){
 const fields=text.split(/(?<!\\)\|/).map(x=>x.trim());
 if(!text.startsWith("|")||!/^P[0-3]/.test(fields[3]))continue;
 const [,feature,initial,prio]=fields;
 counts[initial]=(counts[initial]||0)+1;
 const n=rows.length+1, id="F"+String(n).padStart(3,"0");
 const [,area]=contracts.find(([end])=>n<=end);
 const check = checks.get(id);
 assert(check,"missing acceptance criterion "+id);
 const result=proof.changes[id];
 const anchor="[Аудит "+(line+1)+"](FEATURE_MATRIX.md#L"+(line+1)+")";
 const [state,src,test,evidence,gap]=result??["Перепроверить","см. исходную оценку","ожидается независимый прогон",anchor,"Открыто до приёмки. "+anchor];
 if(result)assert.ok(src&&test&&evidence&&gap&&result.length===5 && result.every(x=>typeof x==="string" && x.trim()));
 rechecked[state]=(rechecked[state]||0)+1;
 rows.push("| "+[id,prio,feature,initial,state,area,src,test,check,evidence,gap].map(escape).join(" | ")+" |");
}
assert.equal(rows.length,309);
assert.deepEqual(counts,{"Полностью":27,"Частично":141,"Поверхностно":35,"Нет":98,"Требует проверки":7,"Заблокировано":1});
for(const k in proof.changes)assert.ok(rows.some(x=>x.startsWith("| "+k+" | ")));
const report=["# Матрица второй итерации","",
"Неизменяемый срез 91d0886. Порядок задаёт ID. Каждый критерий применяется к названной операции. Условия исходного аудита и N01–N12 сохраняются. «Перепроверить» означает сохранение исходной оценки до нового подтверждения. Ссылки на аудит показывают исходное свидетельство и ограничения, не служат приёмкой второй итерации. Индивидуальные критерии — требования к следующей проверке. Текущий статус относится к объёму, описанному в свидетельстве. Не считать непроверенные условия пройденными. Обновление через docs/criteria-*.json, docs/iteration2.json, docs/v2-*-results.json и node scripts/v2-matrix.mjs.","",
"| ID | Приоритет | Целевое поведение | Было | Сейчас | Подсистема | Реализация | Тест | Критерий приёмки | Свидетельство | Ограничения |",
"|---|---|---|---|---|---|---|---|---|---|---|",...rows,""].join("\n");
if(process.argv.includes("--check"))assert.equal(report,readFileSync("FEATURE_MATRIX_V2.md","utf8").replaceAll("\r",""));
else writeFileSync("FEATURE_MATRIX_V2.md",report);
console.log(rows.length,counts,rechecked);
