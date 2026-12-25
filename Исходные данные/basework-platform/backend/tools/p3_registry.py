"""Подготовка совместимого выпуска и отрицательная проверка маршрутов registry v1."""
import json
from copy import deepcopy
from tools.p3_database import RUN,verify


def main():
    import django
    django.setup()
    from django.db import connection
    from central.models import Application
    from central.registry import prepare,validate
    verify(connection,'mw_beta_migrator')
    manifest=deepcopy(Application.objects.get(pk='faq').manifest)
    checks=[]
    for name,routes in [('внешний URL',['https://x.invalid']),('wildcard',['/overview','/*']),('двойной путь',['/overview','//draft']),('dot segment',['/overview','/../draft']),('регулярное выражение',['/overview','/record/.*']),('дубликат',['/overview','/overview']),('неизвестный тип',['/overview',{}])]:
        m={**manifest,'routes':routes}
        try:validate(m)
        except (ValueError,TypeError):checks.append({'check':name,'status':'PASS'})
        else:raise AssertionError('Принят неверный манифест: '+name)
    for mutation in ({'contract_major':2},{'theme_version':'evil'},{'capabilities':['registry.v1','handoff.v1','permissions.v1','identity.v1']},{'ui_origin':'https://*.invalid'}):
        try:validate({**manifest,**mutation})
        except (ValueError,TypeError):checks.append({'check':str(next(iter(mutation))),'status':'PASS'})
        else:raise AssertionError('Принят неверный контракт')
    manifest['ui_release']='1.1.0';prepared=prepare(manifest)
    (RUN/'update-manifest.json').write_text(json.dumps({'prepared':str(prepared.pk),'digest':prepared.digest}),encoding='utf-8')
    (RUN/'registry-routes.json').write_text(json.dumps(checks,ensure_ascii=False,indent=2),encoding='utf-8')
    print('PASS: '+str(len(checks))+' отрицательных registry; выпуск подготовлен, ещё не активирован')


if __name__=='__main__':main()
