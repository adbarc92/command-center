import { mount } from 'svelte'
// Fonts are bundled, not fetched: the app must look the same offline.
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './app.css'
import App from './App.svelte'
import { density } from './lib/shell/density.svelte'
import { palette } from './lib/shell/palette.svelte'
import { theme } from './lib/shell/theme.svelte'

theme.restore()
palette.restore()
density.restore()

const app = mount(App, {
  target: document.getElementById('app')!,
})

export default app
