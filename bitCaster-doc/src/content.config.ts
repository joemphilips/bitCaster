import { defineCollection, z } from 'astro:content'
import { docsLoader } from '@astrojs/starlight/loaders'
import { docsSchema } from '@astrojs/starlight/schema'

export const collections = {
  // Use Starlight's built-in translations for both languages.
  i18n: defineCollection({ loader: async () => ({ en: {}, ja: {} }) }),
  docs: defineCollection({
    loader: docsLoader(),
    schema: docsSchema({
      extend: z.object({
        // Second motto. The landing hero draws it as the reflection of the title in water.
        heroReflection: z.string().optional(),
      }),
    }),
  }),
}
