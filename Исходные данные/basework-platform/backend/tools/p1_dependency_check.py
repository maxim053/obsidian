"""Сверка уже установленного runtime с закреплениями, без установки пакетов."""
import json
import re
import importlib.metadata as metadata
from pathlib import Path
from pip._vendor.packaging.requirements import Requirement

def main():
    checked=[];ignored=[]
    for line in Path('requirements.lock').read_text().splitlines():
        if not re.match(r'^[\w.-]+==',line):continue
        item=Requirement(line.rstrip('\\').strip())
        if item.marker is not None and not item.marker.evaluate():
            ignored.append(str(item));continue
        version=metadata.version(item.name)
        if version not in item.specifier:
            raise RuntimeError('Не совпала закреплённая версия: '+item.name)
        checked.append({'package':item.name,'version':version})
    report={'passed':len(checked),'failed':0,'packages':checked,'platform_exclusions':ignored}
    Path('/run/basework-p1/dependencies.json').write_text(json.dumps(report,ensure_ascii=False,indent=2))
    print(json.dumps(report,ensure_ascii=False))

if __name__=='__main__':main()
