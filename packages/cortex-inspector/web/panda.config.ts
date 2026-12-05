import { defineConfig } from '@pandacss/dev';

/**
 * Cortex brand (docs/brand-vision.md) for the chrome, plus the inspector's
 * validated context-part palette (docs/inspector/product-design.md).
 */
export default defineConfig({
  presets: ['@pandacss/preset-base', '@pandacss/preset-panda'],
  preflight: true,
  include: ['./src/**/*.{ts,tsx}'],
  exclude: [],
  outdir: 'styled-system',
  jsxFramework: 'react',
  theme: {
    extend: {
      tokens: {
        colors: {
          carbon: { value: '#070906' },
          moss: { value: '#13200F' },
          bone: { value: '#F2EBD6' },
          acid: { value: '#B8E23E' },
          amber: { value: '#E5AC51' },
          cinnabar: { value: '#D8553F' },
          part: {
            system: { value: '#338ced' },
            tools: { value: '#84b9f3' },
            slot: { value: '#00a888' },
            observations: { value: '#9887ef' },
            history: { value: '#5d6356' },
            stable: { value: '#e24d8b' },
            headline: { value: '#d28e05' },
            tick: { value: '#a9ae9b' },
          },
        },
        fonts: {
          mono: { value: "'DM Mono', ui-monospace, SFMono-Regular, Menlo, monospace" },
          sans: { value: "'DM Sans', ui-sans-serif, system-ui, sans-serif" },
        },
      },
      semanticTokens: {
        colors: {
          canvas: { value: '#080b07' },
          panel: { value: '#0c110a' },
          raised: { value: '#121a0f' },
          hover: { value: '#18231399' },
          line: { value: 'rgba(242,235,214,0.08)' },
          lineStrong: { value: 'rgba(242,235,214,0.16)' },
          fg: { value: '#F2EBD6' },
          muted: { value: 'rgba(242,235,214,0.64)' },
          faint: { value: 'rgba(242,235,214,0.42)' },
          ghost: { value: 'rgba(242,235,214,0.22)' },
          live: { value: '#B8E23E' },
          warn: { value: '#E5AC51' },
          danger: { value: '#D8553F' },
          memory: { value: '#9887ef' },
        },
      },
    },
  },
  globalCss: {
    'html, body, #root': { height: '100%', background: 'canvas', color: 'fg' },
    body: { fontFamily: 'sans', fontSize: '13px', lineHeight: '1.45', WebkitFontSmoothing: 'antialiased' },
    '::selection': { background: 'rgba(184,226,62,0.25)' },
    '*::-webkit-scrollbar': { width: '10px', height: '10px' },
    '*::-webkit-scrollbar-thumb': { background: 'rgba(242,235,214,0.10)', borderRadius: '10px', border: '2px solid transparent', backgroundClip: 'content-box' },
    '*::-webkit-scrollbar-track': { background: 'transparent' },
    'button': { cursor: 'pointer' },
  },
});
