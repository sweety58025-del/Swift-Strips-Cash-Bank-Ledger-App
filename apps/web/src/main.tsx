import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/inter/index.css'
import interLatinFont from '@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url'
import interLatinExtFont from '@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url'
import swiftLogoUrl from '../../../swift_logo.png?url'
import './index.css'
import App from './App.tsx'
import './design-tokens.css'

for (const href of [interLatinFont, interLatinExtFont]) {
  const preload = document.createElement('link')
  preload.rel = 'preload'
  preload.as = 'font'
  preload.type = 'font/woff2'
  preload.crossOrigin = 'anonymous'
  preload.href = href
  document.head.append(preload)
}
const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
if (favicon) favicon.href = swiftLogoUrl

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
