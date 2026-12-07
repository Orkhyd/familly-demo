export const existsSync = (..._args: unknown[]): boolean => false;
export const mkdirSync = (..._args: unknown[]): void => undefined;
export const readdirSync = (..._args: unknown[]): string[] => [];
export const renameSync = (..._args: unknown[]): void => undefined;
export const copyFileSync = (..._args: unknown[]): void => undefined;
export const rmSync = (..._args: unknown[]): void => undefined;
export const utimesSync = (..._args: unknown[]): void => undefined;
export const chmodSync = (..._args: unknown[]): void => undefined;
export const statSync = (..._args: unknown[]): { mtimeMs: number } => ({ mtimeMs: 0 });
