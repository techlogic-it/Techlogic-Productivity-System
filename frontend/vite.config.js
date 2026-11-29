import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    // F8: the IT guide is imported from ../docs (single source).
    fs: { allow: ['..'] },
    proxy: {
      '/api': 'http://localhost:3001'
    }
  }
})
