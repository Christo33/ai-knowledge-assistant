import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function port(name: string, fallback: number) {
  const raw = process.env[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^\d{1,5}$/u.test(raw) || value < 1 || value > 65535)
    throw new Error('Invalid ' + name);
  return value;
}

const api = 'http://127.0.0.1:' + port('API_PORT', 4200);

export default defineConfig({
  plugins: [react()],
  envDir: '../..',
  server: {
    host: '127.0.0.1',
    port: port('WEB_PORT', 4201),
    strictPort: true,
    proxy: {
      '/api': api,
      '/socket.io': { target: api, ws: true },
    },
  },
});
