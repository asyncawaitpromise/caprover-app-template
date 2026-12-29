import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      // A new version waits until the user accepts it (see UpdatePrompt.tsx).
      registerType: 'prompt',
      // Send cookies with the manifest request, so install works behind a login proxy
      useCredentials: true,
      // App name, colors and icons. Keep theme_color in step with index.html.
      manifest: {
        name: 'My App',
        short_name: 'My App',
        description: 'My App',
        id: '/',
        start_url: '/',
        display: 'standalone',
        theme_color: '#0f172a',
        background_color: '#0f172a',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      // Precaches the built app shell only. There is deliberately no runtimeCaching,
      // so API responses and the SSE stream always go to the network.
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // Web Push handlers live in client/public/push-sw.js
        importScripts: ['/push-sw.js'],
        navigateFallback: '/index.html',
        // Not app pages, so they must reach the network: server routes (OAuth
        // redirects navigate to /api/...) and paths handled by a proxy in front
        // of the app (Cloudflare's /cdn-cgi/ login, /_g/ magic links).
        navigateFallbackDenylist: [/^\/api\//, /^\/health$/, /^\/cdn-cgi\//, /^\/_g\//],
      },
    }),
  ],
  build: {
    outDir: '../dist',
    emptyOutDir: true,
  },
  server: {
    host: true,
    proxy: {
      '/api': process.env.API_PROXY_TARGET || 'http://localhost:8080',
    },
    watch: {
      usePolling: true,
      interval: 5000,
    },
  },
})
