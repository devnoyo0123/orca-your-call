declare module 'node:child_process' {
  export function execFile(file: string, args: string[], options: {
    timeout: number
    cwd?: string
    env?: Record<string, string | undefined>
    maxBuffer?: number
    killSignal?: string
  }, callback: (error: Error | null, stdout: string) => void): {
    stdin: { on(name: 'error', handler: () => void): void; end(input: string): void }
  }
}
declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}
declare module 'node:fs/promises' {
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options: { recursive: true; force: true }): Promise<void>
}
declare module 'node:process' {
  export const env: Record<string, string | undefined>
}
