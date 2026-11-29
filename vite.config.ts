import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { copyToWalkman, removeFromWalkman, scanWalkman, validateWalkmanRoot } from './scripts/walkman-dev.mjs';
import { LOCAL_ROOT, scanLocal, serveAudio } from './scripts/workspace-dev.mjs';
import { createSwimDevRpcState } from './scripts/dev-rpc.mjs';

function walkmanDevPlugin(): Plugin {
  const deviceRoot = () => process.env.WALKMAN_DEV_ROOT || resolve(__dirname, '.dev/walkman');
  const libraryRoot = () => process.env.MP3_WORKSPACE_ROOT || LOCAL_ROOT;
  const devRpc = createSwimDevRpcState(__dirname);

  return {
    name: 'walkman-workspace-dev',
    apply: 'serve',
    configureServer(server) {
      // 统一 Protobuf RPC Web 网关（供纯浏览器开发与 Component Lab 使用）
      server.middlewares.use('/__rpc/', async (request, response) => {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        if (request.method !== 'POST') {
          response.statusCode = 405;
          response.end(JSON.stringify({ error: 'Method Not Allowed' }));
          return;
        }
        try {
          const method = (request.url || '').split('?')[0].replace(/^\/+/, '');
          let body = '';
          for await (const chunk of request) {
            body += chunk;
            if (body.length > 512 * 1024) throw new Error('RPC payload too large');
          }
          const payload = body ? JSON.parse(body) : {};
          const result = await devRpc.handleRpc(method, payload);
          response.end(JSON.stringify(result));
        } catch (error) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
        }
      });

      server.middlewares.use('/__stream', async (request, response) => {
        try {
          await devRpc.serveStream(request, response);
        } catch (error) {
          response.statusCode = 404;
          response.end(String(error));
        }
      });

      // 保留旧测试端点兼容
      server.middlewares.use('/__dev/library', async (request, response) => {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        if (request.method !== 'GET') { response.statusCode = 405; response.end(); return; }
        try { response.end(JSON.stringify(await scanLocal(libraryRoot()))); }
        catch (error) { response.statusCode = 404; response.end(JSON.stringify({ error: String(error) })); }
      });
      server.middlewares.use('/__dev/audio', async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') { response.statusCode = 405; response.end(); return; }
        try {
          const url = new URL(request.url || '/', 'http://localhost');
          const device = url.searchParams.get('area') === 'device';
          const root = device ? (await validateWalkmanRoot(deviceRoot())).music : libraryRoot();
          await serveAudio(request, response, root, url.searchParams.get('path'), device);
        } catch (error) { response.statusCode = 404; response.end(String(error)); }
      });
      server.middlewares.use('/__dev/walkman', async (request, response) => {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        if (request.method !== 'GET') { response.statusCode = 405; response.end(JSON.stringify({ error: '仅支持读取' })); return; }
        try { response.end(JSON.stringify(await scanWalkman(deviceRoot()))); }
        catch (error) { response.statusCode = 404; response.end(JSON.stringify({ error: String(error) })); }
      });
      server.middlewares.use('/__dev/device-operation', async (request, response) => {
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'no-store');
        if (request.method !== 'POST') { response.statusCode = 405; response.end(JSON.stringify({ error: '仅支持 POST' })); return; }
        const origin = request.headers.origin;
        if (!origin || !['http://localhost:1420', 'http://127.0.0.1:1420'].includes(origin) || !request.headers['content-type']?.startsWith('application/json')) {
          response.statusCode = 403; response.end(JSON.stringify({ error: '拒绝跨站设备操作' })); return;
        }
        try {
          let body = '';
          for await (const chunk of request) {
            body += chunk;
            if (body.length > 8192) throw new Error('请求过大');
          }
          const { action, area, path } = JSON.parse(body);
          const result = action === 'copy' ? await copyToWalkman(deviceRoot(), libraryRoot(), path)
            : action === 'remove' ? await removeFromWalkman(deviceRoot(), area, path)
              : (() => { throw new Error('未知操作'); })();
          response.end(JSON.stringify(result));
        } catch (error) { response.statusCode = 400; response.end(JSON.stringify({ error: String(error) })); }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), walkmanDevPlugin()],
  root: 'src',
  base: './',
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src'),
    },
  },
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    rollupOptions: {
      input: resolve(__dirname, 'src/index.html'),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
  },
});
