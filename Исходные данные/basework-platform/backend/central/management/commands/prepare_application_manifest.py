"""Проверка манифеста разработчика; включение остаётся отдельным действием главного."""
import json
from pathlib import Path
from django.core.management.base import BaseCommand,CommandError
from central.registry import prepare


class Command(BaseCommand):
    help='Подготовить registry v1 в операторском процессе без включения приложения.'

    def add_arguments(self,parser):
        parser.add_argument('manifest')

    def handle(self,*args,**options):
        path=Path(options['manifest'])
        if not path.is_absolute() or path.is_symlink():
            raise CommandError('Нужен абсолютный путь к обычному файлу манифеста')
        try:
            if path.stat().st_size>32768:raise ValueError('Манифест слишком велик')
            prepared=prepare(json.loads(path.read_text(encoding='utf-8')))
        except (OSError,ValueError,TypeError,KeyError) as error:
            raise CommandError('Манифест не подготовлен: '+str(error)) from None
        self.stdout.write(json.dumps({'application':prepared.application_id,'prepared':str(prepared.pk),
                                      'digest':prepared.digest},ensure_ascii=False))
