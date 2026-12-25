import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { realpathSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Agent } from 'node:https';
const profile = process.env.BASEWORK_UI_PROFILE || 'basework-local';
if (!['basework-local', 'basework-local-tls', 'basework-p2', 'basework-p3', 'basework-p4', 'basework-server'].includes(profile)) throw new Error('Неизвестный профиль UI');
const serverBuild = profile === 'basework-server';
const p4 = profile === 'basework-p4';
const p3 = profile === 'basework-p3' || p4;
const p2 = profile === 'basework-p2';
const tls = p3 || p2 || profile === 'basework-local-tls';
const certificateRoot = p4 ? '../runtime/p4/fresh/tls/' : p3 ? '../runtime/p3/fresh/tls/' : p2 ? '../runtime/p2/fresh/tls/' : '../runtime/tls/';
const cert = tls ? readFileSync(new URL(certificateRoot + 'server.pem', import.meta.url)) : undefined;
const tlsConfig = tls ? { cert, key: readFileSync(new URL(certificateRoot + 'server-key.pem', import.meta.url)) } : undefined;
const target = p4 ? 'https://127.0.0.1:19013' : p3 ? 'https://127.0.0.1:18913' : p2 ? 'https://127.0.0.1:18813' : tls ? 'https://127.0.0.1:18713' : 'http://127.0.0.1:18711';
const proxy = { target, secure: true, ...(tls ? { agent: new Agent({ ca: cert }) } : {}) };

const root = realpathSync(fileURLToPath(new URL('.', import.meta.url))).replaceAll('\\', '/').toLowerCase();

export default defineConfig({ define: { __BASEWORK_EMBED__: JSON.stringify(p3 || serverBuild) }, plugins: [react(), {
  name: 'basework-p1-source-boundary',
  generateBundle() {
    const modules = [...this.getModuleIds()];
    for (const id of modules) {
      if (id.startsWith('\0')) continue;
      const path = id.split('?')[0];
      if (/^[A-Za-z]:\//.test(path) && !realpathSync(path).replaceAll('\\', '/').toLowerCase().startsWith(root + '/')) {
        this.error('П1: исходник вне собственного проекта: ' + id);
      }
    }
    const runtime = new URL(p4 ? '../runtime/p4/fresh/' : './runtime/', import.meta.url);
    mkdirSync(runtime, { recursive: true });
    writeFileSync(new URL('build-modules.json', runtime), JSON.stringify({ modules }, null, 2));
  },
}], resolve: {
  // Сборка сохраняет логический путь изолированного локального диска Windows.
  preserveSymlinks: true,
}, server: {
  host: '127.0.0.1', port: p4 ? 19012 : p3 ? 18912 : p2 ? 18812 : tls ? 18712 : 18710, strictPort: true, https: tlsConfig,
  allowedHosts: [p4 ? 'shell.basework-p4.localhost' : p3 ? 'shell.basework-p3.localhost' : p2 ? 'shell.basework-p2.localhost' : 'shell.basework-p1.localhost'],
  proxy: { '/api': proxy, '/auth': proxy },
} });
