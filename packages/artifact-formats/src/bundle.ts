// ZIP artifact bundle construction and filename handling.

import JSZip from "jszip";
import { encoder, type FormatExport } from "./shared";

export const ARTIFACT_BUNDLE_CONTENT_TYPE = "application/zip";

export interface ArtifactBundleEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

function sanitizeBundleName(name: string): string {
  const base = name.replaceAll("\\", "/").split("/").pop() ?? "";
  const cleaned = [...base]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join("")
    .trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "artifact";
}

/** How a name is compared: unzipping folds case and Unicode forms, while Windows
 * also replaces invalid characters and ignores trailing dots and spaces. */
function bundleNameKey(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/[<>:"|?*]/g, "_").replace(/[. ]+$/, "");
}

/** Most file systems cap one file name at 255 bytes, and a character outside
 * ASCII takes up to 4 bytes in UTF-8, so a name within the artifact length cap
 * can still be too long to unzip. */
const BUNDLE_NAME_MAX_BYTES = 255;

/** Bytes kept free beside an extension for a copy suffix such as ` (2)`. */
const BUNDLE_SUFFIX_MAX_BYTES = 32;

function utf8Length(text: string): number {
  return encoder.encode(text).byteLength;
}

/** The longest start of `text` that fits in `maxBytes` of UTF-8, never ending
 * inside a character. */
function cutToUtf8Bytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += utf8Length(character);
    if (bytes > maxBytes) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** A name split before its last extension. An extension too long to keep with
 * a copy suffix counts as part of the stem, so a shortened name can always
 * still be told apart by its suffix. */
function splitBundleName(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot) : "";
  if (!extension || utf8Length(extension) > BUNDLE_NAME_MAX_BYTES - BUNDLE_SUFFIX_MAX_BYTES) {
    return { stem: name, extension: "" };
  }
  return { stem: name.slice(0, dot), extension };
}

/** `stem` followed by `tail`, with the stem shortened so the whole name fits in
 * the file name limit. */
function fitBundleName(stem: string, tail: string): string {
  return cutToUtf8Bytes(stem, BUNDLE_NAME_MAX_BYTES - utf8Length(tail)) + tail;
}

/** The first file with a name keeps it. A later one takes the lowest free suffix,
 * which `taken` marks once used. */
function uniqueBundleName(taken: Set<string>, kept: Set<string>, base: string): string {
  const key = bundleNameKey(base);
  if (!kept.has(key)) {
    kept.add(key);
    return base;
  }
  const { stem, extension } = splitBundleName(base);
  for (let copy = 2; ; copy += 1) {
    const candidate = fitBundleName(stem, ` (${copy})${extension}`);
    const candidateKey = bundleNameKey(candidate);
    if (taken.has(candidateKey)) continue;
    taken.add(candidateKey);
    return candidate;
  }
}

/** Package multiple artifacts' bytes into one ZIP. Colliding filenames are
 * disambiguated with a numeric suffix so every entry survives the bundle, and a
 * name too long to unzip is shortened, keeping its extension. Every
 * real name is reserved up front, so a suffix never takes one, wherever that
 * file sits in the list. */
export async function buildArtifactBundle(
  entries: readonly ArtifactBundleEntry[],
): Promise<FormatExport> {
  const zip = new JSZip();
  const files = entries.map((entry) => {
    const { stem, extension } = splitBundleName(sanitizeBundleName(entry.name));
    return { base: fitBundleName(stem, extension), bytes: entry.bytes };
  });
  const taken = new Set(files.map((file) => bundleNameKey(file.base)));
  const kept = new Set<string>();
  for (const file of files) {
    zip.file(uniqueBundleName(taken, kept, file.base), file.bytes);
  }
  const bytes = await zip.generateAsync({ type: "uint8array" });
  return { bytes, contentType: ARTIFACT_BUNDLE_CONTENT_TYPE, extension: "zip" };
}

