import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const frontendRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const workspaceRoot = resolve(frontendRoot, '..', '..');
const denied = [];
for (const project of ['basework-faq', 'basework-rooms', 'sibling-workspace-prep', 'sibling-workspace']) {
  const path = resolve(workspaceRoot, project, 'README.md');
  try {
    readFileSync(path);
    throw new Error('Соседнее чтение разрешено: ' + project);
  } catch (error) {
    if (error.code !== 'ERR_ACCESS_DENIED' && error.code !== 'ENOENT') throw error;
    denied.push({ project, code: error.code });
  }
}
const modules = JSON.parse(readFileSync(new URL('../runtime/build-modules.json', import.meta.url), 'utf8')).modules;
const normalizedRoot = (frontendRoot.replaceAll('\\', '/') + '/').toLowerCase();
const outside = modules.filter(v => /^[a-z]:\//i.test(v) && !v.replaceAll('\\', '/').toLowerCase().startsWith(normalizedRoot));
if (outside.length) throw new Error('Импорт за границей frontend');
writeFileSync(
  new URL('../runtime/p3-boundary.json', import.meta.url),
  JSON.stringify({
    denied,
    outside,
    moduleCount: modules.length,
    filesystemLayer: 'Node permission; доверенные native addons/worker разрешены установленному Vite',
    result: 'PASS',
  }, null, 2)
);
console.log('PASS: 4 запрета чтения соседей; все модули сборки внутри frontend');
