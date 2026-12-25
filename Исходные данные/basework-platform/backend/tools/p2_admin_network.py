"""Прямые HTTPS-атаки на административные границы, без UI и без имитации центра."""
from p2_network import Scenario,HTTPS


def main():
    s=Scenario('admin-network');app=s.login('faq-admin');entry=s.fixture['users']['faq-admin'];state=app.state()
    s.check(state['main'] is False,'Прикладной администратор вошёл по паролю через HTTPS')
    s.check(all(set(user)=={'id','name','username'} for user in state['users']),
            'Прикладная панель получает только UUID, имя и логин')
    role=next(r['id'] for r in state['roles'] if r['code']=='reader')
    cases=[('user',{'username':'forbidden-account','name':'Запрещено'}),
        ('block',{'user':entry['id'],'active':False}),('invitation',{'user':entry['id']}),
        ('group',{'name':'Запрещённая группа','members':[],'active':True}),
        ('main_admin',{'user':entry['id'],'active':True}),
        ('app_admin',{'application':'faq','user':entry['id'],'active':True}),
        ('app_admin',{'application':'rooms','user':entry['id'],'active':True}),
        ('application',{'application':'faq','enabled':False,'registration_revision':1}),
        ('credential_rotate',{'application':'faq','overlap_seconds':0}),
        ('assignment',{'application':'faq','role':role,'user':entry['id'],'group':None,'scope_type':'','scope_id':'','active':True}),
        ('assignment',{'application':'rooms','role':role,'user':entry['id'],'group':None,'scope_type':'','scope_id':'','active':True})]
    before=state['revision']
    for operation,payload in cases:
        status,_=app.change(operation,payload)
        s.check(status==403,'Прямой HTTPS запрет: '+operation+' '+payload.get('application','basework'),http=status)
    s.check(app.state()['revision']==before,'Отклонённые запросы не создали частичных изменений')
    employee=s.login('employee')
    s.check(employee.request('/api/v1/central/state')[0]==403,'Сотрудник не получает административный API')
    s.check(HTTPS().request('/api/v1/health/ready')[0]==200,'Финальная сборка backend и SQL готовы после перезапуска')


if __name__=='__main__':main()
