import { buildRegistry } from './registry.js'

// Every file in ./content is a section. Files starting with "_" are shared helpers.
const modules = import.meta.glob('./content/*.js', { eager: true })

/** The tutorial catalog built from the section files, as buildRegistry() returns it. */
export const registry = buildRegistry(
  Object.entries(modules)
    .filter(([file]) => !file.split('/').pop().startsWith('_'))
    .map(([, sectionModule]) => sectionModule),
)
