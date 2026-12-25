"""Новый краткосрочный сертификат П3; системное доверие не изменяется."""
import ipaddress
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


def main():
    from tools.p3_database import marker
    marker()
    root = Path('/run/basework-p3/tls')
    if root.exists():
        raise SystemExit('Сертификат уже существует; перезапись запрещена')
    root.mkdir()
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'BaseWork P3 temporary localhost')])
    now = datetime.now(timezone.utc)
    names = ['localhost', 'shell.basework-p3.localhost', 'faq.basework-p3.localhost', 'rooms.basework-p3.localhost']
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=2))
            .not_valid_after(now + timedelta(hours=48))
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=True)
            .add_extension(x509.SubjectAlternativeName([*(x509.DNSName(n) for n in names),
                           x509.IPAddress(ipaddress.ip_address('127.0.0.1'))]), critical=False).sign(key, hashes.SHA256()))
    (root / 'server-key.pem').write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    (root / 'server.pem').write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root / 'server.cer').write_bytes(cert.public_bytes(serialization.Encoding.DER))
    metadata = {'subject': cert.subject.rfc4514_string(), 'thumbprint': cert.fingerprint(hashes.SHA1()).hex().upper(),
                'sha256': cert.fingerprint(hashes.SHA256()).hex(), 'not_after': cert.not_valid_after_utc.isoformat(),
                'names': names + ['127.0.0.1'], 'ca': False, 'server_auth_only': True, 'trust_changed': False}
    (root / 'certificate.json').write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(metadata))


if __name__ == '__main__':
    main()
