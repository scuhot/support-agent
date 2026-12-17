import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Built into ../public/admin and served by the Worker as static assets at /admin/.
export default defineConfig({
	root: __dirname,
	base: '/admin/',
	plugins: [react()],
	build: { outDir: '../public/admin', emptyOutDir: true, chunkSizeWarningLimit: 600 },
	server: { proxy: { '/admin/api': 'http://127.0.0.1:8787', '/v1': 'http://127.0.0.1:8787', '/widget': 'http://127.0.0.1:8787', '/demo.html': 'http://127.0.0.1:8787' } },
});
