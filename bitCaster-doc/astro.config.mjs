// @ts-check
import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'

// https://astro.build/config
export default defineConfig({
  output: 'static',
  // Starlight 0.43 follows this option and its default changed to attribute
  // selectors. Keep the :where() selectors so that style specificity stays the same.
  scopedStyleStrategy: 'where',
  site: 'https://bitcasterdoc.com',
  base: process.env.BASE_URL || '/',
  // Astro doesn't honor PORT by default — wire it through explicitly so
  // Aspire's AppHost (which passes the allocated port via PORT) lines up
  // with the dashboard's proxy endpoint.
  server: {
    port: parseInt(process.env.PORT || '4321'),
    host: true,
  },
  integrations: [
    starlight({
      disable404Route: true,
      title: {
        en: 'bitCaster Docs',
        ja: 'bitCaster ドキュメント',
      },
      defaultLocale: 'root',
      locales: {
        root: {
          label: 'English',
          lang: 'en',
        },
        ja: {
          label: '日本語',
        },
      },
      logo: {
        dark: './public/logo.svg',
        light: './public/logo-light.svg',
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/joemphilips/bitCaster',
        },
        { icon: 'discord', label: 'Discord', href: 'https://discord.gg/sUWbTtqfXd' },
      ],
      customCss: ['./src/styles/fonts.css', './src/styles/custom.css'],
      components: {
        Hero: './src/components/LandingHero.astro',
      },
      sidebar: [
        {
          // Short and plain: written for people. See README.md for the rule.
          label: 'For Humans',
          translations: { ja: '人間向け' },
          items: [
            {
              label: 'Getting Started',
              translations: { ja: 'はじめに' },
              items: [{ autogenerate: { directory: 'user-guide/getting-started' } }],
            },
            {
              label: 'Core Concepts',
              translations: { ja: '基本コンセプト' },
              items: [{ autogenerate: { directory: 'user-guide/core-concepts' } }],
            },
          ],
        },
        {
          // Complete and precise: written for AI agents and client developers.
          label: 'For AI',
          translations: { ja: 'AI 向け' },
          items: [
            {
              label: 'CLI and API',
              translations: { ja: 'CLI と API' },
              link: '/technical/',
            },
            {
              label: 'Reference',
              translations: { ja: 'リファレンス' },
              items: [{ autogenerate: { directory: 'technical/reference' } }],
            },
            {
              label: 'Architecture',
              translations: { ja: 'アーキテクチャ' },
              items: [{ autogenerate: { directory: 'technical/architecture' } }],
            },
            {
              label: 'Protocol',
              translations: { ja: 'プロトコル' },
              items: [{ autogenerate: { directory: 'technical/protocol' } }],
            },
          ],
        },
        {
          label: 'Comparison',
          translations: { ja: '類似プラットフォームとの比較' },
          link: '/comparison/',
        },
        {
          label: 'FAQ',
          translations: { ja: 'よくある質問' },
          link: '/faq/',
        },
      ],
    }),
  ],
})
