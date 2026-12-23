// The immutable source order in 91d0886 assigns permanent identifiers.
import { readFileSync,writeFileSync,readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const source=readFileSync("FEATURE_MATRIX.md","utf8").replaceAll("\r","");
const hash=createHash("sha256").update(source).digest("hex");
const proof=JSON.parse(readFileSync("docs/iteration2.json","utf8"));
assert.equal(hash,proof.baselineSHA256,"Use the immutable FEATURE_MATRIX.md at 91d0886");
const contracts=[
 [15,"Runtime","Исполнить в двух изолированных ролях с независимой проверкой, зафиксировать ID, права, результат и отказ при конфликте"],
 [40,"Team UI","Наблюдать двух одновременно работающих исполнителей в ConPTY, сопоставить показания с журналом. Действие над одним не затрагивает другого"],
 [74,"Policy","Проверить allow, ask и deny в основной и дочерней задаче, повтор и отзыв между вопросом и эффектом. Проверить фактическое состояние файлов и процессов"],
 [97,"Models","Сверить выбор, сериализованный запрос и ответ на двух профилях. При неизвестной возможности не передавать параметр без подтверждения"],
 [119,"MCP","Проверить доступный, запрещённый и разорванный сеанс на контрактном сервере, сохранность прав после перезапуска и отсутствие утечек"],
 [132,"Browser","В новом профиле сверить DOM и фактический результат действия на локальной странице, повторить после исправления и проверить отсутствие секретов"],
 [155,"Extensions","Зарегистрировать и воспроизвести на реальном событии CLI, проверить отключение, отказ в запуске, область прав и журнал"],
 [179,"Tools","Проверить видимый эффект и отказ в недоступном пути, сверить дерево и вывод через независимый контроль"],
 [191,"Intelligence","Сопоставить результаты с контрольной выборкой, обработать повреждённый или слишком большой вход и не выдать скрытые данные"],
 [208,"Memory","Проверить наличие разрешённых и отсутствие запрещённых фактов после шести compact, шести перезапусков и смены профиля"],
 [214,"Project","Сверить с журналом после рестарта, проверить отказ от автосохранения и отсутствие незапрошенных файлов"],
 [228,"Session","Проверить на двух проектах, повторно открыть хранилище, сверить файлы, историю, неразрешённые эффекты и учёт расходов"],
 [251,"Goal","Выполнить в CLI и проверить сохранённые переходы после перезапуска. Несвязанный тест, устаревшие или отсутствующие доказательства не закрывают цель"],
 [274,"Usage","Сверить с исходным usage и тарифом при двух параллельных запросах, сбое и повторе. Неизвестные значения не заменять нулём"],
 [290,"Terminal","Выполнить в Windows Terminal и VS Code при смене ширины и потоке событий. Проверить буфер, прокрутку, задержку и режим plain"],
 [309,"Platform","Проверить полный путь на целевой платформе, независимый результат и обработку отказов. Указать версию и воспроизводимый протокол"]
];
for(const path of readdirSync("docs").filter(p=>/^v2-.+-results\.json$/.test(p)).sort()){
 const cells=JSON.parse(readFileSync("docs/"+path,"utf8"));
 for(const [id,value] of Object.entries(cells)){
  assert(!Object.hasOwn(proof.changes,id),"duplicate "+id+" in "+path);
  proof.changes[id]=value;
 }
}
const rows=[],counts={},rechecked={};
const escape=x=>x.replace(/(?<!\\)\|/g,"\\|").replaceAll("\n"," ");

for(const [line,text] of source.split("\n").entries()){
 const fields=text.split(/(?<!\\)\|/).map(x=>x.trim());
 if(!text.startsWith("|")||!/^P[0-3]/.test(fields[3]))continue;
 const [,feature,initial,prio]=fields;
 counts[initial]=(counts[initial]||0)+1;
 const n=rows.length+1, id="F"+String(n).padStart(3,"0");
 const [,area,check]=contracts.find(([end])=>n<=end);
 const result=proof.changes[id];
 const anchor="[Аудит "+(line+1)+"](FEATURE_MATRIX.md#L"+(line+1)+")";
 const [state,src,test,evidence,gap]=result??["Перепроверить","см. исходную оценку","ожидается независимый прогон",anchor,"Открыто до приёмки. "+anchor];
 if(result)assert.ok(src&&test&&evidence&&gap&&result.length===5 && result.every(x=>typeof x==="string" && x.trim()));
 rechecked[state]=(rechecked[state]||0)+1;
 rows.push("| "+[id,prio,feature,initial,state,area,src,test,feature+". "+check,evidence,gap].map(escape).join(" | ")+" |");
}
assert.equal(rows.length,309);
assert.deepEqual(counts,{"Полностью":27,"Частично":141,"Поверхностно":35,"Нет":98,"Требует проверки":7,"Заблокировано":1});
for(const k in proof.changes)assert.ok(rows.some(x=>x.startsWith("| "+k+" | ")));
const report=["# Матрица второй итерации","",
"Неизменяемый срез 91d0886. Порядок задаёт ID. Каждый критерий применяется к названной операции. Условия исходного аудита и N01–N12 сохраняются. «Перепроверить» означает сохранение исходной оценки до нового подтверждения. Ссылки на аудит показывают исходное свидетельство и ограничения, не служат приёмкой второй итерации. Обновление через docs/iteration2.json, docs/v2-*-results.json и node scripts/v2-matrix.mjs.","",
"| ID | Приоритет | Целевое поведение | Было | Сейчас | Подсистема | Реализация | Тест | Критерий приёмки | Свидетельство | Ограничения |",
"|---|---|---|---|---|---|---|---|---|---|---|",...rows,""].join("\n");
if(process.argv.includes("--check"))assert.equal(report,readFileSync("FEATURE_MATRIX_V2.md","utf8").replaceAll("\r",""));
else writeFileSync("FEATURE_MATRIX_V2.md",report);
console.log(rows.length,counts,rechecked);
