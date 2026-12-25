"""Безопасные итоговые метаданные собственных синтетических хранилищ П2."""
import json


def main():
    import django
    django.setup()
    from django.db import connection
    from ownership.models import User
    from central.models import Invitation,Audit,Application
    from django.core.management import call_command
    from tools.p2_database import verify,RUN
    from io import StringIO
    result={'instance':verify(connection,'mw_beta_migrator')}
    with connection.cursor() as cursor:
        cursor.execute('SELECT count(*) FROM django_migrations');result['migration_count']=cursor.fetchone()[0]
    invite=json.loads((RUN/'browser-invitation.json').read_text())
    user=User.objects.get(pk=invite['id']);invitation=Invitation.objects.filter(user=user).latest('expires_at')
    proof={'password_usable':user.has_usable_password(),'invitation_used':invitation.used_at is not None,
           'used_at':invitation.used_at.isoformat() if invitation.used_at else None,'revoked':invitation.revoked_at is not None}
    assert proof['password_usable'] and proof['invitation_used']
    (RUN/'browser-invitation-confirmed.json').write_text(json.dumps(proof,indent=2),encoding='utf-8')
    forbidden={'password','code_hash','secret_hash','unusable_password','totp_key','service_key'}
    result['audit_without_secret_fields']=all(not forbidden.intersection(row.details) for row in Audit.objects.all())
    assert result['audit_without_secret_fields']
    app=Application.objects.get(pk='faq');before=(app.registration_revision,app.generation,app.enabled)
    manifest=RUN/'manifest-command-test.json';manifest.write_text(json.dumps(app.manifest),encoding='utf-8')
    output=StringIO();call_command('prepare_application_manifest',str(manifest),stdout=output)
    app.refresh_from_db()
    result['manifest_command_prepared_without_activation']=(app.registration_revision,app.generation,app.enabled)==before
    assert result['manifest_command_prepared_without_activation']
    (RUN/'readback.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf-8')
    print('PASS: приглашение принято, история без секретов, CLI не включает приложение',flush=True)


if __name__=='__main__':main()
