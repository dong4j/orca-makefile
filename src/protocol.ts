/** JSON exchanged between the panel and its Node worker. Absolute paths stay in the worker. */
export type ProjectView = { key: string; name: string; kind: 'git' | 'folder'; local: boolean }
export type ProjectAvatar = { owner: string; path: string }
export type CatalogView = { projects: ProjectView[]; activeProjectKey: string | null; truncated: boolean }
export type CheckoutView = { key: string; name: string; context: string; kind: 'main' | 'worktree' | 'folder' }
export type ProjectContents = { checkouts: CheckoutView[]; activeCheckoutKey: string | null }
export type CheckoutRef = { projectKey: string; checkoutKey: string }
export type MakefileView = { key: string; path: string }
export type FileRef = CheckoutRef & { file: MakefileView }
export type TargetView = { name: string; note: string; source: string; line: number }
export type FileContents = { targets: TargetView[]; warnings: string[]; runnable: boolean }
export type IndexedFile = { file: MakefileView; contents: FileContents | null }
export type RunRef = FileRef & { target: string; manual: boolean }

declare module 'orca' {
  interface PluginRequests {
    'makefile.catalog': { output: CatalogView }
    'makefile.project': { input: { projectKey: string }; output: ProjectContents }
    'makefile.avatar': { input: { projectKey: string }; output: ProjectAvatar | null }
    'makefile.scan': { input: CheckoutRef; output: { files: MakefileView[]; skipped: number } }
    'makefile.targets': { input: CheckoutRef & { files: MakefileView[] }; output: IndexedFile[] }
    'makefile.run': { input: RunRef; output: { terminalId: string; title: string; focused: boolean } }
  }
}
