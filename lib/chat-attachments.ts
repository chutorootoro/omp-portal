/**
 * Safe file attachments for the chat composer.
 *
 * Images keep omp's native image content path. Every other allowed file is
 * converted to text (documents) or decoded (text) before it is sent, matching
 * what `omp` does for `@file` arguments: `<file name="...">...</file>` blocks
 * inside the prompt. Executables and shell launchers are never accepted.
 */

export const MAX_ATTACHED_IMAGES = 10;
export const MAX_ATTACHED_IMAGE_BYTES = 10 * 1024 * 1024;
/** Non-image files become prompt text, so they follow omp's 5MB text limit. */
export const MAX_ATTACHED_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHED_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHED_FILES = MAX_ATTACHED_IMAGES;

export const ATTACHABLE_IMAGE_EXTENSIONS: Record<string, true> = {
  png: true, jpg: true, jpeg: true, gif: true, webp: true, bmp: true, ico: true, avif: true, svg: true,
};

/** Formats omp's markit engine converts to markdown server-side. */
export const ATTACHABLE_DOCUMENT_EXTENSIONS: Record<string, true> = {
  pdf: true, docx: true, pptx: true, xlsx: true, epub: true,
};

/** Plain-text formats decoded as UTF-8. Scripts are deliberately absent. */
export const ATTACHABLE_TEXT_EXTENSIONS: Record<string, true> = {
  txt: true, text: true, md: true, markdown: true, mdx: true, rst: true, tex: true, log: true,
  csv: true, tsv: true, json: true, jsonl: true, ndjson: true, yaml: true, yml: true, xml: true,
  toml: true, ini: true, cfg: true, conf: true, properties: true, env: true,
  html: true, htm: true, css: true, scss: true, sass: true, less: true,
  js: true, jsx: true, mjs: true, cjs: true, ts: true, tsx: true, vue: true, svelte: true, astro: true,
  py: true, rb: true, go: true, rs: true, java: true, kt: true, kts: true, swift: true, c: true, h: true,
  cc: true, cpp: true, cxx: true, hpp: true, hh: true, cs: true, php: true, pl: true, lua: true, r: true,
  scala: true, clj: true, ex: true, exs: true, erl: true, hs: true, dart: true,
  sql: true, graphql: true, gql: true,
};

/** Extensions that must never reach the composer, even as text. */
export const BLOCKED_ATTACHMENT_EXTENSIONS: Record<string, true> = {
  exe: true, com: true, bat: true, cmd: true, msi: true, scr: true, pif: true, cpl: true,
  sh: true, bash: true, zsh: true, fish: true, ksh: true, csh: true, ps1: true, psm1: true, vbs: true, vbe: true,
  jar: true, app: true, dmg: true, deb: true, rpm: true, apk: true, ipa: true,
  dll: true, so: true, dylib: true, bin: true, elf: true,
  zip: true, rar: true, "7z": true, tar: true, gz: true, bz2: true, xz: true, iso: true,
};

export type AttachmentKind = "image" | "document" | "text";

export function getAttachmentExt(fileName: string): string {
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1).toLowerCase() : "";
}

export function getAttachmentKind(fileName: string): AttachmentKind | null {
  const ext = getAttachmentExt(fileName);
  if (!ext || BLOCKED_ATTACHMENT_EXTENSIONS[ext]) return null;
  if (ATTACHABLE_IMAGE_EXTENSIONS[ext]) return "image";
  if (ATTACHABLE_DOCUMENT_EXTENSIONS[ext]) return "document";
  if (ATTACHABLE_TEXT_EXTENSIONS[ext]) return "text";
  return null;
}

export function isImageAttachmentFile(file: File): boolean {
  if (getAttachmentKind(file.name) === "image") return true;
  return file.type.startsWith("image/") && getAttachmentKind(file.name) !== null;
}

export function maxAttachmentBytes(kind: AttachmentKind): number {
  return kind === "image" ? MAX_ATTACHED_IMAGE_BYTES : MAX_ATTACHED_FILE_BYTES;
}

export interface AttachmentSelection {
  accepted: File[];
  rejected: string[];
}

/** Filter a drop/paste batch to safe, in-limit files and report why others were dropped. */
export function selectAttachmentFiles(files: readonly File[], remaining: number): AttachmentSelection {
  const rejected: string[] = [];
  const valid: File[] = [];
  for (const file of files) {
    const kind = getAttachmentKind(file.name);
    if (!isValidAttachmentName(file.name) || kind === null) {
      rejected.push(`Unsupported file type: ${file.name}`);
      continue;
    }
    const maxBytes = maxAttachmentBytes(kind);
    if (file.size > maxBytes) {
      rejected.push(`${file.name} is larger than ${Math.round(maxBytes / (1024 * 1024))}MB`);
      continue;
    }
    valid.push(file);
  }
  const accepted = valid.slice(0, Math.max(0, remaining));
  if (valid.length > accepted.length) {
    rejected.push(`A message can include at most ${MAX_ATTACHED_FILES} attachments`);
  }
  return { accepted, rejected };
}

export function isValidAttachmentName(fileName: string): boolean {
  return Boolean(fileName)
    && fileName !== "."
    && fileName !== ".."
    && !fileName.includes("\0")
    && !fileName.includes("/")
    && !fileName.includes("\\")
    && getAttachmentKind(fileName) !== null;
}

/** `accept` attribute for the composer's file picker. */
export const ATTACHMENT_ACCEPT = [
  ...Object.keys(ATTACHABLE_IMAGE_EXTENSIONS).map((ext) => `.${ext}`),
  ...Object.keys(ATTACHABLE_DOCUMENT_EXTENSIONS).map((ext) => `.${ext}`),
  ...Object.keys(ATTACHABLE_TEXT_EXTENSIONS).map((ext) => `.${ext}`),
].join(",");

export function sanitizeAttachmentName(fileName: string): string {
  return fileName.replace(/["\r\n\t]/g, "_").trim() || "file";
}

/** Wrap extracted text the same way `omp` wraps `@file` arguments. */
export function buildAttachedFileBlock(fileName: string, text: string): string {
  return `<file name="${sanitizeAttachmentName(fileName)}">\n${text}\n</file>`;
}

export interface AttachedTextFile {
  name: string;
  text: string;
}

export function composeMessageWithAttachedFiles(
  message: string,
  files: readonly AttachedTextFile[],
): string {
  if (!files.length) return message;
  const blocks = files.map((file) => buildAttachedFileBlock(file.name, file.text));
  return message.trim() ? `${message}\n\n${blocks.join("\n\n")}` : blocks.join("\n\n");
}
