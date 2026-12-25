"""Фактический TLS loopback: проверка цепочки/имени, guard и отказ plaintext."""
from pathlib import Path
import ssl
import json
import http.client
import hashlib

ROOT=Path(__file__).resolve().parents[2]
def main():
    cert=ROOT/'runtime/tls/server.pem'
    context=ssl.create_default_context(cafile=str(cert))
    assert context.check_hostname and context.verify_mode==ssl.CERT_REQUIRED
    results=[]
    for route,expected in [('/api/v1/health/live',200),('/api/v1/health/ready',200),
                           ('/api/v1/basework/bootstrap',401),('/auth/basework/login',200)]:
        connection=http.client.HTTPSConnection('127.0.0.1',18713,context=context,timeout=5)
        connection.connect()
        peer=connection.sock.getpeercert(binary_form=True)
        version=connection.sock.version()
        connection.request('GET',route,headers={'Host':'shell.basework-p1.localhost:18712'})
        response=connection.getresponse();response.read()
        assert response.status==expected,(route,response.status)
        assert 'no-store' in (response.getheader('Cache-Control') or '')
        results.append({'route':route,'status':response.status,'tls':version,'peer_sha256':hashlib.sha256(peer).hexdigest()})
        connection.close()
    connection=http.client.HTTPConnection('127.0.0.1',18713,timeout=5)
    try:
        connection.request('GET','/api/v1/health/live')
        response=connection.getresponse()
    except (OSError,http.client.HTTPException):
        plaintext_rejected=True
    else:
        response.read();plaintext_rejected=response.status>=400
    finally:connection.close()
    assert plaintext_rejected
    report={'passed':5,'failed':0,'certificate_validation':True,'hostname_validation':True,
            'plaintext_rejected':plaintext_rejected,'requests':results}
    (ROOT/'runtime/tls/network-checks.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps(report,ensure_ascii=False))

if __name__=='__main__':main()
