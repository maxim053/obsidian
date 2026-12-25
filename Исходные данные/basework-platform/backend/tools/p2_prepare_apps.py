"""Подготовка двух собственных runtime; только синтетические удостоверения П2."""
import json
import shutil
from pathlib import Path

ROOT=Path(__file__).resolve().parents[2]
RUN=ROOT/'runtime/p2/fresh'
fixture=json.loads((RUN/'synthetic-fixture.json').read_text(encoding='utf-8'))
for app,project,port in [('faq','basework-faq',18820),('rooms','basework-rooms',18830)]:
    root=ROOT.parent/project
    run=root/'runtime/p2'
    if run.exists():
        raise SystemExit('Runtime приложения уже существует; сверить до повторной подготовки')
    run.mkdir(parents=True)
    (run/'tls').mkdir()
    for name in ('server.pem','server-key.pem'):
        shutil.copy2(RUN/'tls'/name,run/'tls'/name)
    marker={'project':'basework-p2-20261102','application':app,'synthetic_only':True}
    (run/'instance.json').write_text(json.dumps(marker),encoding='utf-8')
    value={'application':app,'origin':f'https://{app}.basework-p2.localhost:{port}',
        'issuer':'https://shell.basework-p2.localhost:18812','center':'https://127.0.0.1:18813',
        **{k:fixture['applications'][app][k] for k in ('credential_id','service_key')}}
    (run/'trust.json').write_text(json.dumps(value),encoding='utf-8')
    if app=='faq':
        shutil.copy2(root/'fixtures/faq.fixture.json',run/'faq.synthetic.json')
    print('Подготовлен отдельный runtime '+project+'; ключ только своего приложения')
