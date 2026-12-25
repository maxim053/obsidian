"""Естественное истечение допуска без ротации и без искусственного изменения часов."""
import json
import sys
import time
from p2_network import Scenario, HTTPS, RUN, PORTS


def main():
    s=Scenario('expiry-'+sys.argv[1]);path=RUN/'expiry-private.json'
    if sys.argv[1]=='start':
        client=s.login('employee');values={}
        for app in PORTS:
            _,value,_=s.launch(client,app);values[app]=value
            s.check(118<value['expires']-time.time()<=120,'Реальный срок допуска 120 секунд: '+app)
        path.write_text(json.dumps(values),encoding='utf-8')
    else:
        for app,value in json.loads(path.read_text()).items():
            s.check(time.time()>value['expires'],'Срок допуска действительно истёк: '+app)
            s.check(HTTPS('https://127.0.0.1:'+str(PORTS[app])).request('/api/p2/read',token=value['token'])[0]==401,'Истёкший допуск не читает данные: '+app)


if __name__=='__main__':main()
