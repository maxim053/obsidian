"""Сверка всех строк синтетической PostgreSQL до/после миграции без выгрузки значений."""
import hashlib
import json
import sys
import uuid


def main():
    import django
    django.setup()
    from django.db import connection,transaction
    from data_isolation.context import scope,StatementSigner
    from tools.p2_database import RUN,verify
    runtime=verify(connection,'mw_beta_migrator')
    phase=sys.argv[1]
    if phase not in {'before','after'}:raise ValueError('Неверный этап')
    tables={}
    token=scope.set({'kind':'control'})
    try:
        with transaction.atomic(),connection.execute_wrapper(StatementSigner(connection,uuid.uuid4().hex)),connection.cursor() as c:
            c.execute("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename<>'django_migrations' ORDER BY tablename")
            names=[x[0] for x in c.fetchall()]
            for name in names:
                c.execute('SELECT to_jsonb(t)::text FROM public.'+connection.ops.quote_name(name)+' t')
                rows=sorted(x[0] for x in c.fetchall())
                tables[name]={'count':len(rows),'sha256':hashlib.sha256(json.dumps(rows,ensure_ascii=False).encode()).hexdigest()}
    finally:scope.reset(token)
    result={'runtime':runtime,'tables':tables}
    if phase=='after':
        before=json.loads((RUN/'night-migration-before.json').read_text(encoding='utf-8'))
        result['unchanged']=before['tables']==tables
        result['changed_tables']=[name for name in names if before['tables'].get(name)!=tables[name]]
    with (RUN/('night-migration-'+phase+'.json')).open('x',encoding='utf-8') as f:
        json.dump(result,f,ensure_ascii=False,indent=2)
    if phase=='after' and not result['unchanged']:raise AssertionError('Изменились строки при миграции')
    print('PASS: '+phase+', таблиц '+str(len(tables)),flush=True)


if __name__=='__main__':main()
