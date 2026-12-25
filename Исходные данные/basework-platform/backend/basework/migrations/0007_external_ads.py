"""Приложение bloggers стало external-ads: активные назначения переносятся новыми записями.

Назначения неизменяемы (0002_guards), поэтому старые записи отзываются, а не переименовываются.
Отзыв закрывает сессии и доверенные устройства затронутых пользователей штатным триггером.
"""
from django.db import migrations, models
from django.db.models import Q
from django.utils import timezone

NEW = ('marketplace', 'reports', 'sources', 'airflow', 'external-ads', 'faq', 'rooms')
KNOWN = NEW + ('bloggers',)


def move(old, new):
    def run(apps, editor):
        model = apps.get_model('basework', 'ApplicationAccess')
        for row in model.objects.filter(application=old, revoked_at__isnull=True):
            if not model.objects.filter(user_id=row.user_id, application=new, revoked_at__isnull=True).exists():
                model.objects.create(user_id=row.user_id, application=new, created_at=row.created_at)
            model.objects.filter(pk=row.pk).update(revoked_at=timezone.now())
    return run


class Migration(migrations.Migration):
    dependencies = [('basework', '0006_administrator_tier')]
    operations = [
        migrations.RemoveConstraint(model_name='applicationaccess', name='basework_known_application'),
        migrations.AlterField(model_name='applicationaccess', name='application',
                              field=models.CharField(choices=[(v, v) for v in NEW], max_length=24)),
        migrations.AddConstraint(model_name='applicationaccess', constraint=models.CheckConstraint(
            condition=Q(application__in=KNOWN), name='basework_known_application')),
        migrations.RunPython(move('bloggers', 'external-ads'), migrations.RunPython.noop),
    ]
