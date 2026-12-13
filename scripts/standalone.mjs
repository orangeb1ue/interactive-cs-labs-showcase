import { readFile, writeFile } from 'node:fs/promises'
import { build } from 'vite'
import react from '@vitejs/plugin-react'

// Keep the Pages build separate. The portable file uses one inline script so
// browsers can open it directly without fetching ES modules over file://.
const { output } = await build({
  configFile: false,
  plugins: [react()],
  build: {
    write: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: 'src/main.tsx',
      output: { format: 'iife', inlineDynamicImports: true },
    },
  },
})
const script = output.find(item => item.type === 'chunk' && item.isEntry)
const css = output.find(item => item.fileName.endsWith('.css'))
if (!script || !css) throw Error('Missing application bundle or stylesheet')

const icon = (await readFile('chip.svg')).toString('base64')
const html = (await readFile('index.html', 'utf8'))
  .replace('./chip.svg', 'data:image/svg+xml;base64,' + icon)
  .replace('</head>', () => '<style>' + css.source + '</style></head>')
  .replace('<script type="module" src="./src/main.tsx"></script>',
    () => '<script>' + script.code.replace(/<\/script/gi, '<\\/script') + '</script>')
if (html.includes('src="./src/')) throw Error('Unexpected entry point')
await writeFile('ILP-Lab.html', html)
