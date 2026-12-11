import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const previewApiTarget = process.env.API_UPSTREAM ?? 'http://localhost:3001'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:3001",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  preview: {
    allowedHosts: ['swift-strips-cash-bank-ledger-app.onrender.com'],
    proxy: {
      '/api': {
        target: previewApiTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
})
