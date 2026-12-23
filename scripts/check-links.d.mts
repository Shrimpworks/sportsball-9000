// Types for scripts/check-links.mjs (kept by hand; the script is plain Node with no build step).
export type LinkProblem = { line: number; target: string; reason: string };
export type TreeIO = { readFile(path: string): string; exists(path: string): boolean; isDir(path: string): boolean };
export function stripCode(markdown: string, options?: { inline?: boolean }): string;
export function extractLinks(markdown: string): { target: string; line: number }[];
export function isExternal(target: string): boolean;
export function headingAnchors(markdown: string): Set<string>;
export function checkFile(file: string, io: TreeIO): LinkProblem[];
