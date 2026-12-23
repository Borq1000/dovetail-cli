# Независимая сверка матрицы V2

23 декабря 2026 года, Windows x64, Node 24.24.0, отдельное дерево `c2d26e3`. Все номера строк ниже относятся к этому снимку. Исходный аудит `91d0886` и JSON оценок сохранены. Для проверки провайдеров использованы локальные адаптеры и серверы на loopback. Платные API не вызывались.

**Три отметки «Полностью» требуют исправления.** Для F133, F216 и F220 воспроизведены нарушения собственных критериев матрицы. Для F058 оценка «Нет» устарела. Сценарий в конце документа на этом снимке возвращает код 1 с тремя ID. В 32 выбранных файлах прошёл 161 тест, 8 пропущены, сбоев нет. Структурная проверка охватывает все 309 строк. Повторные запуски охватывают все тестовые файлы, названные для 48 полных оценок V2, и выборку остальных сценариев. Для части требований полного независимого прогона нет.

## Сохранность 309 требований

Сверены строки `git show 91d0886:FEATURE_MATRIX.md` с [матрицей](../FEATURE_MATRIX_V2.md#L7) по порядку, названию, приоритету и исходной оценке. Независимый разбор восьми файлов `docs/v2-*-results.json` с проверкой повторных ключей до преобразования пар в объект дал 309 уникальных ID F001–F309. Все 11 колонок непусты. Для каждого ID все пять полей из JSON совпали с отображением. Пропущенных и добавленных строк нет. У F282 смешанный приоритет P2 для кода, P3 для тем. Фильтр только по точному значению P2 пропустит эту строку. SHA-256 исходника после удаления CR равен `14c76cb9533ea18d71f3a49c31cc658b6dba21b0f15ff837358fc4e4b1962fef`.

| Срез | Полностью | Частично | Поверхностно | Нет | Требует проверки | Заблокировано |
|---|---:|---:|---:|---:|---:|---:|
| Исходный | 27 | 141 | 35 | 98 | 7 | 1 |
| V2 в c2d26e3 | 48 | 249 | 5 | 3 | 2 | 2 |
| Из них P0 | 9 | 50 | 0 | 2 | 0 | 0 |

Из исходных 27 полных отметок 19 сохранены, 8 понижены до «Частично» (F005, F065, F075, F078, F110, F215, F228, F298). Девять текущих полных P0 — F041, F080, F147, F158, F203, F207, F249, F252, F270. Полнота отдельной операции не закрывает соответствующее направление P0 целиком.

В 307 строках удалось разрешить хотя бы одну явную ссылку на файл в колонке тестов, включая сокращения `xxx.test` и `xxx.e2e` как `test/xxx.test.ts` и `test/xxx.e2e.ts`. Все 75 различных найденных файлов существуют. F268 ссылается только на инспекцию `lastLimits`, F308 на три команды npm. Для 188 строк в реализации указан явный путь, все 54 разных распознанных пути существуют. Остальные содержат, например, имена символов и команд. Проверка ссылок не подтверждает содержание тестов.

[Генератор](../scripts/v2-matrix.mjs#L9) добавляет 16 общих сценариев к названиям операций. Например, для F001 про одиночный цикл требуется запуск двух ролей. В [строках 46–47](../scripts/v2-matrix.mjs#L46) пропущенный результат становится «Перепроверить», а оценка в заполненной записи проверяется только на непустую строку. `--check` подтверждает воспроизводимость Markdown, но не проверяет соответствие свидетельств критерию. Для следующей ревизии полезно отдельно контролировать допустимые статусы, отсутствие дубликатов внутри каждого JSON и наличие теста именно для заявленного эффекта.

## Что изменить в оценках

| ID | Рекомендация на проверенном снимке | Воспроизведение и причина |
|---|---|---|
| [F133](v2-memory-results.json#L2) | Частично | В режиме build и ask включить log для PreToolUse и PostToolUse. Создать и изменить Skill через `/skills` для user и project. Оба файла изменены. В проекте 11 новых событий, включая две завершённые операции, у user 0. [Пользовательская ветка](../src/extensions/manage.ts#L165) пишет напрямую без Broker.effect. Матрица заявляет журнал для операции без различения областей. |
| [F216](v2-memory-results.json#L331) | Частично | После перезапуска точный путь `C:\work\readme.txt` дал 0 совпадений вместо 1. Запрос `content` дал 2 вместо 0. [Store.search](../src/store/index.ts#L170) ищет в сериализованном JSON вместе с ключами и удвоенными обратными слешами. Идентификаторы и изоляция от второго проекта работают. |
| [F220](v2-memory-results.json#L359) | Частично | Архив исключён из `--last`, [list](../src/store/index.ts#L160) вернул флаг true. При явном [resume(ID)](../src/store/index.ts#L360) поле отсутствует, [оперативный статус](../src/interactive.ts#L556) теряет признак архива. [Имеющийся тест](../test/sessions-v2.test.ts#L4) проверяет выбор по ID в памяти, не сверяет признак и не открывает БД заново. |
| [F058](v2-policy-results.json#L121) | Частично | [Команда /deps test](../src/interactive.ts#L1648) и [тесты F058](../test/dependencies-v2.test.ts#L150) уже присутствуют. Повторены два отказа. Две положительные Docker-проверки пропущены без образа. [Реализованная область](dependencies-v2.md) ограничена разовой установкой npm в контейнере с локальным кэшем. Универсального разрешения на установку для модели нет. |

## Границы свидетельств и уточнения

| ID | Наблюдавшийся результат |
|---|---|
| F001–015, F016–040 | Локальные orchestration, board, metrics, registry-v2, dashboard и terminal-extras прошли. [F022](v2-ux-results.json#L44) подтверждает переключение F6. [Фикстура](../test/dashboard.test.ts#L15) подставляет 2500 мс, точность хода времени не проверяется. Живые окна терминалов в этой серии не открывались. |
| F041–074 | В отдельном опыте два Config с bindChild, по одному Store на каталог, шесть политик и два режима plan/build. 66 прямых вызовов Broker. В каждом сочетании проверены чтение marker и наличие файла после create_file. В plan, read-only и custom с запретом процесса проверен отказ test. В build/ask повторное создание с отзывом родительского доверия внутри подтверждения в обеих ролях оставило файл отсутствующим. Это проверка исполнителя, без запуска реальной песочницы. |
| F075–097, F252–274 | [F079](../test/provider-contracts.e2e.ts#L132) в исходном тесте проверяет сохранённый флаг и количество POST. Ниже дополнительно проверены фильтрация двух профилей, отключение избранного и отсутствие генерации. F080 покрыт [тремя локальными адресатами](../test/handoff.e2e.ts#L239). Для [F269–271](v2-model-results.json#L366) в тесте CLI присутствует `/stats role`, а сверка квитанции проверяется [на уровне Store](../test/store.test.ts#L31). Проба ниже вызывает сами команды. Два открытых резерва, один неизвестный исход, один переданный в метаданных повтор. До сверки общий input равен null, после получены 52 входных, 11 выходных токенов, 123 микроевро и ноль удержаний. Подлинность квитанции, реальное параллельное HTTP-исполнение и баланс кабинета этот опыт не проверяет. |
| F098–132 | Повторены [stdio и локальный HTTP](../test/mcp.test.ts#L58). F104 использует дополнительный опыт старой ревизии, для его воспроизведения нужен разрыв после счётчика эффекта. Для F120–131 сохранены границы уже опубликованных опытов. Новый запуск Chrome здесь не выполнялся. |
| F133–155 | Для F135 существующие тесты вызывают [template](../test/extensions.test.ts#L71). Ниже подтверждены вызов `/skills` через диспетчер, отказ без генерации, конфликт имён и одна передача принятого аргумента. Для F136 и F140 проверены области и подстановка. Для F145–147, F152–153 и F155 есть [отдельный процесс](../test/extensions-v2.test.ts#L248), запрет записи и журнал сжатия. В пробе ниже за Stop следуют PreCompact и PostCompact. После отключения правил новая пара не появилась. Ограничение для user указано в F133. |
| F156–191 | Для F158–159, F162, F165–167 прошли access, tools и developer-tools. У [Glob](../test/tools.test.ts#L272) положительный пример проверяет один шаблон. Для F180 [100/100](intelligence.md#L68) — выборка [item900–999](../eval/intelligence.mjs#L55) после загрузки страниц. Это не доля найденных файлов на первой странице. Стенд 100 000 файлов отдельно не запускался. |
| F192–214 | [G06](../test/continuity.test.ts#L18) выполняет шесть циклов и Store.transfer. Проба memory-probe дала шесть из шести для каждого из семи видов содержательных маркеров, FILE — 0 в контексте и 6 в журнале, автоуменьшение 10 246 → 351 байт. В копии стенда перед циклом добавлены и закреплены за A четыре факта global, project, session, decision. После каждого открытия Knowledge.context вернул 4 для A и 0 для B. После transfer с текстом Public и повторного открытия оба получили 0. Отдельно прошёл [I02](../test/retention.e2e.ts#L19) с 240 ходами CLI, 12 перезапусками и сменой Chat/Responses на loopback. Его стоит добавить к F192–194, F203 и F207. |
| F215–228, F294 | Коды возврата resume, resume --last, --continue и sessions равны 0. Для [F294](v2-platform-results.json#L23) в [A16](../test/commands.e2e.ts#L174) есть создание и список, вызовов restore и rewind в двух указанных E2E нет. Проба ниже показала отказ от восстановления, согласие, проверку файла после undo/redo, отдельную ветку /rewind, /fork и /clear. Для F228 подтверждены отказ, экспорт и сохранение прежних байтов при повторной записи в существующий файл. Отдельной гонки с заменой пути не было. |
| F229–251 | [goal-check](../scripts/goal-check.mjs#L168) проверяет, что подкоманды не стали новыми целями и CLI распознаёт /goals и /todo. Для F229, F242–244, F248–250 отдельно повторён [протокол очереди](v2-acceptance.md#L78) с 120 повторами `goal abc `, отказом от первой правки, принятием второй, приоритетом 8 и двумя переоткрытиями. Сохранены ID, revised, safe2, review2 и paused. После resume один вызов адаптера. После stop отменённая цель исчезла из /todo и сохранилась в /goals. В пяти отрицательных опытах штатного скрипта статус запуска blocked, очереди paused, несвязанный тест с exit 0 не закрыл цель. |
| F275–309 | Повторены проверки dashboard, terminal-extras, acceptance и gateway. F290 относится к синтетическому потоку. Наблюдаемую плавность в VS Code и Windows Terminal эти числа не подтверждают. Для F301, F308, F309 живое окно IDE, macOS и платные подключения в этой серии не проверялись. |

## Повторение

Команды рассчитаны на чистое дерево с установленными зависимостями. В сериях ниже переменные DOVETAIL и ключи провайдеров отсутствовали. Результаты приводятся раздельно, скрипты наблюдений не входят в число тестов.

~~~powershell
npm.cmd run build
node scripts/v2-matrix.mjs --check
node docs/audit/memory-probe.mjs
node scripts/goal-check.mjs

function Invoke-MatrixGroup([string]$Names) {
  $files = $Names.Split(' ') | ForEach-Object { "dist/test/$_.js" }
  node --test --test-concurrency=2 --test-reporter=tap @files
}
# 108 прошли, 5 пропусков, 14,65 с
Invoke-MatrixGroup 'access.test security.test authority.test provider-contracts.e2e handoff.e2e extensions-v2.test extensions.test tools.test developer-tools.test continuity.test store.test commands.e2e project.e2e sessions-v2.test queue.test providers.ledger.test provider-contracts.test'
# 34 прошли, 2 пропуска, 62,74 с
Invoke-MatrixGroup 'retention.e2e retention-v2.test dependencies-v2.test pin-egress.test dashboard.test terminal-extras.test registry-v2.test orchestration.e2e board.test metrics.test'
# 19 прошли, 1 пропуск, 16,99 с
Invoke-MatrixGroup 'scoped-approval.test providers.test mcp.test gateway.e2e acceptance.e2e'
~~~

Пропуски первой серии касались двух Docker-проверок доступа, Skill в Docker и двух проверок Linux SDK. Во второй серии пропущены обе Docker-проверки F058, в третьей — изолированная локальная Ollama. Совпадение числа тестов с будущей ревизией не требуется.

## Контрольная проба CLI

Сохранён исполняемый пример проверки фактических команд. Ввод терминала и редактор программные, адаптер модели локальный. Проект, второй корень и состояние создаются во временном каталоге. Код 1 на `c2d26e3` фиксирует F133, F216 и F220. После исправления всех трёх ожидается код 0. Команда из корня проекта после сборки выполняет только следующий блок JavaScript.

~~~powershell
$source = Get-Content -Raw -Encoding utf8 docs/matrix-qa.md
$probe = [regex]::Match($source, '(?ms)^~~~js\r?\n(.*?)^~~~\r?$').Groups[1].Value
if (-not $probe) { throw 'Probe not found' }
$probe | node --input-type=module
~~~

~~~js
import { Store } from './dist/src/store/index.js';
import { Config } from './dist/src/config.js';
import { Terminal } from './dist/src/tui/index.js';
import { interactive } from './dist/src/interactive.js';
import { registerAdapter } from './dist/src/providers/index.js';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, mkdtempSync, realpathSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const dir = realpathSync.native(mkdtempSync(join(tmpdir(),'dt-qa-')));
const [root,other,home]=['one','two','state'].map(n=>join(dir,n));
for(const p of [root,other,home]) mkdirSync(p,{mode:0o700});
let db, calls=0, requests=[];
try {
  const config=new Config(home,root);
  config.trust(true);
  registerAdapter('matrix-qa',()=>({
    estimate(){return {input:300,output:100}},
    async *generate(req) {
      calls++; requests.push(JSON.stringify(req.messages));
      yield {type:'text.delta', text:'ok'};
      yield {type:'usage',usage:{input:3,output:1}};
      yield {type:'completed'};
    }
  }));
  const tariff={currency:'EUR',input:2,output:4,cached:1};
  for (const id of ['one','two']) config.save(id,{
    provider:'custom',protocol:'matrix-qa',model:id,baseURL:'http://127.0.0.1:1',
    capabilities:{tools:'yes',streaming:'no',contextTokens:65536,maxOutputTokens:512},tariff
  });
  const skill=join(root,'.agents','skills','sample');
  mkdirSync(skill,{recursive:true});
  writeFileSync(join(skill,'SKILL.md'),'Inspect {{args}}');
  db=new Store(root,home);
  const a=db.create('one','build').id;
  db.append(a,'message.user',{content:'Hello'});
  const b=db.create('one','build').id;
  db.append(b,'message.user',{content:'C:\\work\\readme.txt'});
  const hold=()=>db.reserve(b,'one',{input:100,output:20},tariff);
  const k=hold(), second=hold();
  db.markChargeUnknown(b,k,{completed:false});
  db.settle(second,{input:2,output:1},{completed:true,retries:1});
  db.archive(b,true);
  db.close();
  db=new Store(other,home);
  assert.equal(db.search('readme').length,0);
  assert.throws(()=>db.resume(b));
  db.close();
  db=new Store(root,home);
  assert.equal(db.resume().id,a);
  const session=db.resume(b);
  const result={archivedInList:db.list().find(s=>s.id===b).archived,
    archivedOnResume:session.archived??null, literalPath:db.search('C:\\work\\readme.txt').length,
    jsonKey:db.search('content').length,partialInput:db.usage(b).input};
  for(const s of [process.stdin,process.stdout]) Object.defineProperty(s,'isTTY',{value:true});
  const hooks=join(root,'.agents','hooks.json');
  writeFileSync(hooks,JSON.stringify({version:1,rules:
    ['PreToolUse','PostToolUse','PreCompact','PostCompact','SessionStart','SessionEnd','Stop'].map(event=>({event,action:'log'}))
  }));
  const out=[];
  Terminal.prototype.write=t=>out.push(String(t));
  Terminal.prototype.run=async function(dispatch){
    const send=async (line,...answers)=>{
      const start=out.length;
      this.ask=async label=>{assert.ok(answers.length,label);return answers.shift()};
      await dispatch(line,new AbortController().signal);
      assert.equal(answers.length,0,line);
      return out.slice(start).join('\n');
    };
    this.editor=async seed=>seed.includes('name:')?'Inspect {{args}}':'Edited {{args}}';
    await send('/hooks enable project','yes');
    await send('/checkpoint start');
    for(const scope of ['user','project']){
      const n=scope+':extra';
      const before=db.events(b).length;
      await send('/skills create '+n,...scope==='project'?['yes','yes']:['yes']);
      await send('/skills edit '+n,'yes');
      const file=join(scope==='project'?join(root,'.agents'):home,'skills','extra','SKILL.md');
      assert.match(readFileSync(file,'utf8'),/Edited/);
      const events=db.events(b).slice(before);
      result[scope+'Events']=events.length;
      result[scope+'Ops']=events.filter(e=>e.type==='operation.finished').length;
    }
    assert.match(await send('/skills extra ping'),/Specify/);
    await send('/skills project:extra reject','no'); assert.equal(calls,0);
    const extra=join(root,'.agents','skills','extra','SKILL.md');
    assert.match(readFileSync(extra,'utf8'),/Edited/);
    await send('/checkpoint restore start','no');
    assert.ok(existsSync(extra));
    await send('/checkpoint restore start','yes');
    assert.ok(!existsSync(extra));
    await send('/undo','yes');
    assert.match(readFileSync(extra,'utf8'),/Edited/);
    await send('/redo','yes');
    assert.ok(!existsSync(extra));
    result.checkpoint=true;
    result.archiveInStatus=/"archived":\s*true/.test(await send('/status'));
    assert.equal(result.archivedInList,true);
    await send('/profile favorite on');
    const favorites=await send('/models favorites');
    assert.match(favorites,/one/); assert.doesNotMatch(favorites,/two/);
    await send('/profile favorite off');
    assert.doesNotMatch(await send('/models favorites'), /one/);
    await send('/cost reconcile '+k+' 50 10 25 4','local receipt','yes');
    assert.match(await send('/cost'),/local receipt/);
    await send('/limits 3 2 1');
    assert.match(await send('/limits'), /60000/);
    result.reconciled=db.usage(b);
    assert.equal(result.reconciled.input,52);
    assert.equal(result.reconciled.output,11);
    assert.equal(result.reconciled.byCurrency.EUR.spentMicros,123);
    assert.equal(result.reconciled.pending,0);
    assert.equal(result.partialInput,null);
    await send('/skills sample reject','no'); assert.equal(calls,0);
    await send('/skills sample accepted','yes','workspace');
    assert.equal(calls,1); assert.match(requests[0],/Inspect accepted/);
    result.skillCalls=calls;
    db.append(b,'tool.result',{name:'read_file',ok:true,content:'x'.repeat(9000)});
    await send('/compact');
    const log=db.events(b).filter(e=>e.type==='hook.event').map(e=>e.data.event);
    assert.deepEqual(log.slice(-3),['Stop','PreCompact','PostCompact']);
    await send('/hooks off','yes');
    const before=db.events(b).filter(e=>e.type==='hook.event').length;
    db.append(b,'message.user',{content:'Next'});
    db.append(b,'tool.result',{name:'read_file',ok:true,content:'x'.repeat(9000)});
    await send('/compact');
    assert.equal(before,db.events(b).filter(e=>e.type==='hook.event').length);
    assert.match(await send('/usage'),/spentMicros/);
    const dest=join(root,'log.json');
    await send('/export log.json','no');
    assert.ok(!existsSync(dest));
    await send('/export log.json','yes');
    assert.match(readFileSync(dest,'utf8'),/sample|Inspect/);
    const original=readFileSync(dest,'utf8');
    assert.match(await send('/export log.json','yes'),/exist/i);
    assert.equal(readFileSync(dest,'utf8'),original);
    assert.ok(!db.outstanding().length);
    await send('/rename Archived');
    assert.match(await send('/status'),/Archived/);
    const prev=db.events(b).find(e=>e.type==='message.user');
    await send('/rewind '+prev.seq,'yes');
    assert.match(await send('/history'),/readme/);
    assert.doesNotMatch(await send('/history'),/Inspect/);
    await send('/fork');
    assert.match(await send('/history'),/readme/);
    await send('/clear');
    assert.doesNotMatch(await send('/history'),/readme/);
    result.rewind=true;
  };
  await interactive({db,session,config,permission:'ask',plain:true,cmd:'resume',overrides:{},
    limits:{maxSteps:6,maxActions:5,timeoutMs:30000}});
  console.log(JSON.stringify(result,null,2));
  const failures=[];
  if(!result.userOps||!result.projectOps) failures.push('F133');
  if(result.literalPath!==1||result.jsonKey!==0) failures.push('F216');
  if(!result.archivedOnResume||!result.archiveInStatus) failures.push('F220');
  if(failures.length) {console.error('Open:',failures.join(', '));process.exitCode=1;}
} finally {db?.close(); rmSync(dir,{recursive:true,force:true});}
~~~
