// Types for scripts/third-party-notices.mjs (kept by hand; the script is plain Node with no build step).
import type { Plugin } from 'vite';

export type TextFile = { name: string; text: string };
export type ShippedPackage = {
  lockPath: string;
  name: string;
  version: string;
  license: string;
  source: string | null;
  licenseFiles: TextFile[];
  noticeFiles: TextFile[];
  copyright: string[];
  dependencies: string[];
};
/** One entry of src/audio/credits.json. */
export type AudioAsset = {
  id: string;
  file: string;
  title: string;
  author: string;
  source: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  changes: string;
  checked: string;
  evidence: string;
};
export const NOTICES_FILE: string;
export const AUDIO_LICENSES: readonly string[];
export const AUDIO_CREDITS: string;
export const AUDIO_DIR: string;
export function checkAudioEntry(entry: unknown): string[];
export function collectAudioAssets(options?: { root?: string }): AudioAsset[];
export const PERMISSIVE_LICENSES: readonly string[];
export function checkLicense(expression: unknown): string | null;
export function packageNameFromLockPath(lockPath: string): string;
export function lockPathFromFile(relPath: string): string | null;
export function copyrightLines(licenseText: string): string[];
export function renderNotices(packages: readonly ShippedPackage[], audio?: readonly AudioAsset[]): string;
export function bannerFor(packages: readonly ShippedPackage[]): string;
export function collectShippedPackages(options?: { root?: string }): ShippedPackage[];
export function packagesForModules(moduleIds: readonly string[], packages: readonly ShippedPackage[], root: string): { packages: ShippedPackage[]; unknown: string[] };
export function thirdPartyNotices(options?: { root?: string }): Plugin;
