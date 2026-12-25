"""Сверка синтетической схемы П2 перед совместимой миграцией П3 и после неё."""
import hashlib
import json
import sys
import uuid
from tools.p3_database import RUN,verify


def main():
    import django
    django.setup()
    from django.db import connection,transaction
    from data_isolation.context import scope,StatementSigner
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
                expression="to_jsonb(t)-'browser_scope'" if name=='central_handoff' else 'to_jsonb(t)'
                c.execute('SELECT ('+expression+')::text FROM public.'+connection.ops.quote_name(name)+' t')
                rows=sorted(x[0] for x in c.fetchall())
                tables[name]={'count':len(rows),'sha256':hashlib.sha256(json.dumps(rows,ensure_ascii=False).encode()).hexdigest()}
    finally:scope.reset(token)
    result={'runtime':runtime,'tables':tables,'excluded_new_column':'central_handoff.browser_scope'}
    if phase=='after':
        before=json.loads((RUN/'transition-before.json').read_text(encoding='utf-8'))
        result['unchanged']=before['tables']==tables
        result['changed_tables']=[name for name in names if before['tables'].get(name)!=tables[name]]
    with (RUN/('transition-'+phase+'.json')).open('x',encoding='utf-8') as f:json.dump(result,f,ensure_ascii=False,indent=2)
    if phase=='after' and not result['unchanged']:raise AssertionError('Изменились прежние строки')
    print('PASS: '+phase+', таблиц '+str(len(tables)),flush=True)


if __name__=='__main__':main()
