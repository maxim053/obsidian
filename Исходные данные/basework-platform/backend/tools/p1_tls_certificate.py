"""Одноразовый сертификат сервера П1. Доверие Windows здесь не изменяется."""
from pathlib import Path
from datetime import datetime,timedelta,timezone
import ipaddress
import json
from cryptography import x509
from cryptography.x509.oid import NameOID,ExtendedKeyUsageOID
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives import hashes,serialization

def main():
    from tools.p1_database import marker
    marker()
    root=Path('/run/basework-p1/tls')
    if root.exists():raise RuntimeError('Сертификат уже подготовлен; не перезаписывать')
    root.mkdir()
    key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'BaseWork P1 temporary localhost')])
    now=datetime.now(timezone.utc)
    cert=(x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
        .serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=2)).not_valid_after(now+timedelta(hours=24))
        .add_extension(x509.BasicConstraints(ca=False,path_length=None),critical=True)
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),critical=True)
        .add_extension(x509.SubjectAlternativeName([x509.DNSName('localhost'),x509.DNSName('shell.basework-p1.localhost'),
            x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]),critical=False)
        .sign(key,hashes.SHA256()))
    (root/'server-key.pem').write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
    (root/'server.pem').write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root/'server.cer').write_bytes(cert.public_bytes(serialization.Encoding.DER))
    metadata={'subject':cert.subject.rfc4514_string(),'thumbprint_sha1':cert.fingerprint(hashes.SHA1()).hex().upper(),
              'sha256':cert.fingerprint(hashes.SHA256()).hex(),'not_after':cert.not_valid_after_utc.isoformat(),
              'ca':False,'purpose':'Только синтетический HTTPS П1, localhost/127.0.0.1/shell.basework-p1.localhost',
              'trust_installed':False}
    (root/'certificate.json').write_text(json.dumps(metadata,ensure_ascii=False,indent=2))
    print(json.dumps(metadata,ensure_ascii=False))

if __name__=='__main__':main()
