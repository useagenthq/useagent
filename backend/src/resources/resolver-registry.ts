import { trimTrailingChars } from "../util/trim-trailing";
import {
  RunIntakeError,
  type ResourceDescriptor,
  type ResourceReference,
  type ResourceResolver,
} from "./types";

const HTTP_REFERENCE_RE = /https?:\/\/[^\s<>|"'`)\]}]+/giu;
const BARE_GITHUB_REFERENCE_RE = /(?<![\w.-])github\.com\/[^\s<>|"'`)\]}]+/giu;

function trimTrailingPunctuation(raw: string): string {
  return trimTrailingChars(raw, ".,;:!?");
}

export function extractResourceReferences(text: string): ResourceReference[] {
  let references: ResourceReference[] = [];
  for (const pattern of [HTTP_REFERENCE_RE, BARE_GITHUB_REFERENCE_RE]) {
    // `references` is in order and disjoint, and one pattern's matches come in order without
    // overlapping each other, so a match overlaps a kept reference only if it overlaps the first
    // one that ends after it starts. That pointer only moves forward, so the walk is linear;
    // checking every kept reference for each match was quadratic (30 ms on 64 KiB of short URLs).
    const kept: ResourceReference[] = [];
    let next = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      if (start === undefined) continue;
      const raw = trimTrailingPunctuation(match[0]);
      const end = start + raw.length;
      while (next < references.length && references[next]!.end <= start) next++;
      if (next < references.length && references[next]!.start < end) continue;
      kept.push({ raw, start, end });
    }
    references = [...references, ...kept].toSorted((left, right) => left.start - right.start);
  }
  return references;
}

export class ResourceResolverRegistry {
  readonly #resolvers: readonly ResourceResolver[];

  constructor(resolvers: readonly ResourceResolver[]) {
    const providers = new Set<string>();
    for (const resolver of resolvers) {
      if (!resolver.provider.trim() || providers.has(resolver.provider)) {
        throw new Error(`duplicate or blank resource resolver provider: ${resolver.provider}`);
      }
      providers.add(resolver.provider);
    }
    this.#resolvers = [...resolvers];
  }

  resolve(reference: ResourceReference): readonly ResourceDescriptor[] {
    const resolvers = this.#resolvers.filter((resolver) => resolver.supports(reference));
    if (resolvers.length === 0) {
      // Ordinary user-authored web links remain prompt text. Only a registered
      // provider may turn a URL into a durable authority-bearing resource.
      return [];
    }
    if (resolvers.length > 1) {
      throw new RunIntakeError({
        code: "resource_ambiguous",
        message: `More than one resource provider claimed ${reference.raw}`,
        provider: null,
        reference: reference.raw,
        action: "Select the resource explicitly.",
      });
    }
    return resolvers[0]!.resolve(reference).resources;
  }
}
