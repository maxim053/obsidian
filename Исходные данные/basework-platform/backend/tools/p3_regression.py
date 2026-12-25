"""Повтор неизменённых проверок П2 в П3 с точной проверкой нового экземпляра."""
import importlib
import sys
from tools import p3_database

if sys.argv[1] not in {'p2_sql_checks','p2_api_checks'}:
    raise SystemExit('Неизвестная регрессия')
# Меняется только адрес нового проверяемого стенда, сами проверки и роли прежние.
sys.modules['tools.p2_database']=p3_database
importlib.import_module('tools.'+sys.argv[1]).main()
