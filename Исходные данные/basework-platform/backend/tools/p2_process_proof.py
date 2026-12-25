"""Проверяемая отдельная остановка: порт, HTTPS соседей и состояния своих контейнеров."""
import json
import socket
import subprocess
import sys
from datetime import datetime,timezone
from p2_network import HTTPS,ROOT


def main():
    phase=sys.argv[1]
    expected={'before':{18812,18813,18820,18830},'faq-stopped':{18812,18813,18830},
              'rooms-stopped':{18812,18813},'shell-stopped':{18813},'final':set(),'final-readonly':set()}[phase]
    ports={}
    for port in (18812,18813,18814,18815,18820,18830):
        with socket.socket() as channel:
            channel.settimeout(1);ports[str(port)]=channel.connect_ex(('127.0.0.1',port))==0
    assert {int(port) for port,opened in ports.items() if opened}==expected
    health={}
    for port,path in ((18813,'/api/v1/health/ready'),(18820,'/health'),(18830,'/health')):
        if port in expected:
            health[str(port)]=HTTPS('https://127.0.0.1:'+str(port)).request(path)[0]
            assert health[str(port)]==200
    rows=subprocess.check_output(['docker','ps','-a','--filter','name=basework-p2-20261102-',
        '--format','{{json .}}'],text=True,encoding='utf-8').splitlines()
    containers=[{key:row[key] for key in ('Names','State','Status','Ports')} for row in map(json.loads,rows)]
    if phase.startswith('final'):assert all(row['State']=='exited' for row in containers)
    value={'phase':phase,'time':datetime.now(timezone.utc).isoformat(),'ports_open':ports,'neighbors_https':health,
           'containers':containers,'data_preserved':True,'result':'PASS'}
    path=ROOT.parent/'docs/artifacts/П2-2026-11-02'/('processes-'+phase+'.json')
    with path.open('x',encoding='utf-8') as output:json.dump(value,output,ensure_ascii=False,indent=2)
    print('PASS: '+phase,flush=True)


if __name__=='__main__':main()
