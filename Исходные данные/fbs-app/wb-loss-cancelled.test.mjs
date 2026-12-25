import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const cases={
  removed:'Отмена с исключением из поставки WB',
  retained:'Отмена с сохранением в составе WB',
  'seller-waiting':'Отмена продавцом до обновления статуса WB',
  client:'Отмена покупателем',
  'fully-reduced':'Отгрузка уже уменьшена до найденного товара',
  'partly-reduced':'Отгрузка уже уменьшена частично',
  incremental:'Два одинаковых добавления и повтор после открытия базы',
  'unknown-create':'Потерянный ответ списания сверяется без повторного создания',
  'below-found':'Недостача найденного товара запрещает списание',
  'extra-demand':'Посторонний товар в отгрузке запрещает списание',
  'foreign-history':'Другая поставка в истории запрещает списание',
  'foreign-member':'Посторонний заказ WB запрещает списание',
  'cancelled-found':'Отмена другого заказа не расширяет списание ненайденных',
  'missing-active':'Исчезновение активного задания требует сверки',
  returned:'Возврат не получает исключение для отмены',
  'duplicate-document':'Два списания с одним именем требуют сверки',
  mixed:'В WB переносятся только активные ненайденные, повтор учитывает перенос',
  active:'Обычное списание с переносом и реальным изменением состава WB',
  role:'Сборщик не получает допуск списания',
  'restricted-context':'Исключение отмены запрещает маркировку, доставку и создание отгрузки',
  'lost-put':'Потерянный ответ уменьшения сохраняет найденное и сверяется после открытия базы',
};
for(const [scenario,title] of Object.entries(cases)) test(title,()=>{
  const env={...process.env,FBS_TEST_CANCELLED_CASE:scenario};
  delete env.NODE_TEST_CONTEXT;
  const child=spawnSync(process.execPath,['--test','wb-loss-cancelled-fixture.mjs'],{
    cwd:import.meta.dirname,env,encoding:'utf8',timeout:60000,
  });
  assert.equal(child.status,0,child.stdout+'\n'+child.stderr+(child.error??''));
  assert.match(child.stdout,/tests 1/);
});
