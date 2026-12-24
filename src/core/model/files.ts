// Facts about one path of the repository: its Nx / workspace project, whether it is a test, its language.
import path from 'node:path'

export type Project = { name: string; root: string }

/** Test files: specs, Cypress, Cucumber features and step definitions, e2e folders. */
export const isTestPath = (filePath: string) =>
  /\.(spec|test|cy)\.[tj]sx?$|\.feature$|step-definitions|(^|\/)(e2e|cypress)\//.test(filePath)

/** The language bucket of a path (drives symbols, highlighting and the review order). */
export function languageOf(filePath: string): string {
  if (/\.tsx?$/.test(filePath)) return 'ts'
  if (/\.html$/.test(filePath)) return 'html'
  if (/\.s?css$/.test(filePath)) return 'scss'
  if (/\.json$/.test(filePath)) return 'json'
  if (/\.ya?ml$/.test(filePath)) return 'yaml'
  if (/\.md$/.test(filePath)) return 'md'
  return 'other'
}

/**
 * The project a path belongs to: the nearest folder with a project.json at the head (or the merge
 * base, for deleted projects), named by that file's "name". Cached per folder.
 */
export function createProjectLookup(snapshot: {
  head: string
  mergeBase: string
  headTree: Set<string>
  baseTree: Set<string>
  readAt: (rev: string, filePath: string) => string | null
}): (filePath: string) => Project {
  const { head, mergeBase, headTree, baseTree, readAt } = snapshot
  const projectCache = new Map<string, Project>()
  return function projectOf(filePath: string): Project {
    let dir = path.posix.dirname(filePath)
    while (dir && dir !== '.') {
      if (projectCache.has(dir)) return projectCache.get(dir)!
      const projectJsonPath = `${dir}/project.json`
      if (headTree.has(projectJsonPath) || baseTree.has(projectJsonPath)) {
        let name = dir
        try {
          name = JSON.parse(readAt(headTree.has(projectJsonPath) ? head : mergeBase, projectJsonPath) as string).name ?? dir
        } catch {
          // not JSON: the folder names the project
        }
        const project = { name, root: dir }
        projectCache.set(dir, project)
        return project
      }
      dir = path.posix.dirname(dir)
    }
    return { name: '(workspace root)', root: '' }
  }
}
