"""Неверные JSON-типы через настоящий HTTPS центрального backend."""
import hashlib
from tools.p3_network import Scenario


def main():
    s=Scenario('p3-center-protocol')
    employee=s.login('employee');root=s.login('reserve')
    for label,value in [('null',None),('string','1'),('boolean',True),('float',1.0),('array',[]),('object',{})]:
        redeem=s.direct_launch(employee)
        launch={'app':'faq','origin':redeem['origin'],'attempt':redeem['attempt'],
                'challenge':hashlib.sha256(redeem['verifier'].encode()).hexdigest(),'channel':redeem['channel'],'contract':value}
        status,_=employee.post('/api/v1/central/launch',launch)
        s.check(status==400,'HTTPS launch отклоняет '+label,http=status)
        status,_=s.internal('faq','redeem',{**redeem,'contract':value})
        s.check(status==400,'HTTPS redeem отклоняет '+label,http=status)
        status,grant=s.internal('faq','redeem',redeem)
        s.check(status==200,'Правильный код не погашен после '+label,http=status)
        permission={'sid':grant['sid'],'sub':grant['sub'],'assignment_revision':grant['assignment_revision'],
                    'session_generation':grant['session_generation'],'action':'read','resource_type':'document','resource_id':'faq',
                    'contract':value,'aud':'faq','iss':redeem['iss']}
        status,_=s.internal('faq','authorize',permission)
        s.check(status==400,'HTTPS authorize отклоняет '+label,http=status)
        status,result=s.internal('faq','authorize',{**permission,'contract':1})
        s.check(status==200 and result['allowed'] is True,'Правильный допуск работает после '+label,http=status)
    for label,value in [('null',None),('string','5'),('boolean',True),('float',1.5),('array',[]),('object',{}),('negative',-1),('above_limit',301)]:
        before=root.state()
        status,_=root.change('credential_rotate',{'application':'faq','overlap_seconds':value})
        after=root.state()
        s.check(status==400 and all(before[k]==after[k] for k in ('revision','credentials','audit')),
                'HTTPS ротация '+label+' отклонена без изменения ключей/версии/аудита',http=status)


if __name__=='__main__':main()
