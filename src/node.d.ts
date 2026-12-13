// Just the piece of Node's API the worker uses, so `tsc` passes without @types/node.
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): unknown
}

declare module 'node:path' {
  export function dirname(p: string): string
  export function join(...parts: string[]): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}
