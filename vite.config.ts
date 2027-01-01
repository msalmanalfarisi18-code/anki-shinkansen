import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig(() => {
  return {
    plugins: [
      react(), 
      tailwindcss(),
      VitePWA({
        registerType: 'autoUpdate',
        devOptions: {
          enabled: false
        },
        manifest: {
          id: '/',
          name: 'Anki Shinkansen',
          short_name: 'AnkiShinkansen',
          description: 'Universal Anki-grade spaced repetition & Doc2Anki flashcard studio',
          start_url: '/',
          scope: '/',
          orientation: 'any',
          theme_color: '#09090b',
          background_color: '#09090b',
          display: 'standalone',
          icons: [
            {
              src: '/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any'
            },
            {
              src: '/icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'maskable'
            },
            {
              src: '/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any'
            },
            {
              src: '/icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable'
            }
          ]
        },
        workbox: {
          maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          skipWaiting: true,
          navigateFallbackDenylist: [/^\/api\//],
          globPatterns: ['**/*.{js,css,html,ico,svg}'],
          runtimeCaching: [
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365
                },
                cacheableResponse: {
                  statuses: [0, 200]
                }
              }
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365
                },
                cacheableResponse: {
                  statuses: [0, 200]
                }
              }
            }
          ]
        }
      })
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (
              id.includes('/firebase/') ||
              id.includes('\\firebase\\') ||
              id.includes('/@firebase/') ||
              id.includes('\\@firebase\\')
            ) {
              return 'vendor-firebase';
            }
            if (
              id.includes('/recharts/') ||
              id.includes('\\recharts\\') ||
              id.includes('/d3-') ||
              id.includes('\\d3-') ||
              id.includes('/victory-vendor/') ||
              id.includes('\\victory-vendor\\')
            ) {
              return 'vendor-recharts';
            }
            if (id.includes('/pdfjs-dist/') || id.includes('\\pdfjs-dist\\')) {
              return 'vendor-pdfjs';
            }
            if (id.includes('/mammoth/') || id.includes('\\mammoth\\')) {
              return 'vendor-mammoth';
            }
            if (
              id.includes('/sql.js/') ||
              id.includes('\\sql.js\\') ||
              id.includes('/jszip/') ||
              id.includes('\\jszip\\')
            ) {
              return 'vendor-archive-sql';
            }
            if (id.includes('/katex/') || id.includes('\\katex\\')) {
              return 'vendor-katex';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
