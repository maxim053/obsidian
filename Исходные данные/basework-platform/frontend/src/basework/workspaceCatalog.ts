export const workspaceOrder = ['marketplace', 'fbs-analytics', 'reports', 'external-ads', 'external-ads-crm', 'internal-ads', 'airflow', 'office', 'faq', 'rooms', 'sources', 'loads'];

export const workspaceDescriptions: Record<string, string> = {
  marketplace: 'Товары и продажи',
  'fbs-analytics': 'Сборка, выкуп, матрица и план WB',
  reports: 'Детализация и финансовый свод',
  'external-ads': 'Размещения и просмотры',
  'external-ads-crm': 'Сделки, блогеры, оплаты, отправки и приоритеты',
  'internal-ads': 'Сравнение карточек и конкурентов WB',
  airflow: 'Процессы и запуски',
  office: 'Онлайн-статусы и голосовые звонки',
  faq: 'Вопросы и ответственные',
  rooms: 'Расписание и бронирование',
  sources: 'Загрузки WB и Ozon',
  loads: 'Источники и процессы Airflow',
};

export const workspaceKeywords: Record<string, readonly string[]> = {
  marketplace: ['товары', 'продажи', 'маркетплейс'],
  'fbs-analytics': ['аналитика', 'fbs', 'выкуп', 'матрица', 'габариты', 'спп', 'план'],
  reports: ['детализация', 'финансы', 'отчет', 'отчёт'],
  'external-ads': ['блогер', 'блогеры', 'реклама', 'амбассадоры', 'интеграции', 'размещения', 'просмотры'],
  'external-ads-crm': ['учет', 'учёт', 'внешняя', 'реклама', 'блогеры', 'сделки', 'интеграции', 'амбассадоры', 'оплаты', 'отправки', 'приоритеты', 'crm'],
  'internal-ads': ['карточки', 'сравнение', 'конкуренты', 'артикулы', 'запросы', 'фотоворонка'],
  airflow: ['процессы', 'запуски', 'dag'],
  office: ['офис', 'звонки', 'голос', 'сотрудники', 'онлайн', 'связь', 'позвонить'],
  faq: ['справочник', 'faq', 'вопросы', 'ответственные', 'контакты'],
  rooms: ['переговорки', 'комнаты', 'бронь', 'встречи', 'календарь'],
  sources: ['wb', 'ozon', 'загрузки', 'источники'],
  loads: ['airflow', 'wb', 'ozon', 'wildberries', 'пропуски', 'сбор', 'загрузки'],
};

function orderRank(id: string): number {
  const rank = workspaceOrder.indexOf(id);
  return rank === -1 ? workspaceOrder.length : rank;
}

export function orderWorkspaces<T extends { id: string }>(applications: readonly T[]): T[] {
  return [...applications].sort((a, b) => orderRank(a.id) - orderRank(b.id));
}

export function filterWorkspaces<T extends { id: string; title: string }>(
  applications: readonly T[],
  rawQuery: string,
): T[] {
  const query = rawQuery.trim().toLocaleLowerCase('ru-RU');
  if (!query) return [];
  return applications.filter(app => {
    const haystack = [
      app.id,
      app.title,
      app.id === 'faq' ? 'Справочник команды' : '',
      workspaceDescriptions[app.id] || '',
      ...(workspaceKeywords[app.id] || []),
    ].join(' ').toLocaleLowerCase('ru-RU');
    return haystack.includes(query);
  });
}
