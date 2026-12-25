import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const cases={
  removed:'Закрытие допускает исключённую отмену покупателя',
  retained:'Закрытие допускает отмену в составе поставки',
  seller:'Закрытие допускает подтверждённую отмену продавца',
  ordinary:'Закрытие обычной поставки сохраняется',
  boxes:'Короба и закрытие используют тот же проверенный состав',
  active:'Исчезновение действующего заказа блокирует закрытие',
  foreign:'Посторонний заказ блокирует закрытие',
  duplicate:'Повтор номера в составе блокирует закрытие',
  'no-status':'Неполные статусы блокируют закрытие',
  'duplicate-status':'Неоднозначные статусы блокируют закрытие',
  returned:'Возврат не получает исключение отмены',
  'foreign-history':'Другая поставка в истории блокирует закрытие',
  identity:'Изменённая исходная идентичность блокирует закрытие',
  'no-history':'Пропавшая история блокирует закрытие',
  unadmitted:'Недопущенный ранее заказ не получает исключение',
  revoked:'Отзыв отмены перед отправкой блокирует закрытие',
  changed:'Изменение состава перед отправкой блокирует закрытие',
  subset:'Тело запроса не может сократить проверяемый состав',
  restricted:'Исключение закрытия не разрешает маркировку и документы',
};
for(const [scenario,title] of Object.entries(cases))test(title,()=>{
  const env={...process.env,FBS_TEST_CANCELLED_CASE:'delivery-'+scenario};delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','wb-loss-cancelled-fixture.mjs'],{
    cwd:import.meta.dirname,env,encoding:'utf8',timeout:60000,
  });
  assert.equal(child.status,0,child.stdout+'\n'+child.stderr+(child.error??''));
  assert.match(child.stdout,/tests 1/);
});
