import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
// IBM Plex is bundled so the app needs no font service and also runs offline.
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import '@fontsource/ibm-plex-mono/400.css'
import '@fontsource/ibm-plex-mono/500.css'
import '@fontsource/stix-two-text/latin-400.css'
import '@fontsource/stix-two-text/latin-500.css'
import './index.css'
import './appearance/palettes.css'
import './appearance/styles.css' // Flat, Soft or Vivid: how much color and depth the chrome carries
import App from './App.jsx'
import { startAppearance } from './appearance/appearance.js'
import { DEMO, installDemo } from './demo/demoMode.js'

if (DEMO) installDemo() // the static demo has no backend: see demo/demoMode.js

startAppearance() // sets the color scheme and accessibility options on <html> before the first render, so nothing flashes

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
