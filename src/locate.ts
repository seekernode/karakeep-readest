import { parseHTML } from "linkedom";

/** Characters of context Karakeep stores either side of a highlight (`HIGHLIGHT_CONTEXT_LENGTH`). */
export const CONTEXT_LENGTH = 32;

/**
 * Minimum gap, as a fraction of the document, between the nearest and the
 * second-nearest occurrence for a position hint to pick one. Readest positions
 * are paragraph-grained, so closer occurrences are reported as ambiguous.
 */
const MIN_HINT_SEPARATION = 0.01;

/**
 * The text Karakeep counts highlight offsets in: every text node of the article
 * fragment, parsed into a container element, concatenated in document order.
 */
export function karakeepText(html: string): string {
  const { document } = parseHTML("<!doctype html><html><body><div></div></body></html>");
  const root = document.querySelector("div");
  if (!root) return "";
  root.innerHTML = html;
  let out = "";
  const walk = (node: { childNodes: ArrayLike<unknown> }) => {
    for (const child of Array.from(node.childNodes) as Array<{
      nodeType: number;
      textContent: string | null;
      childNodes: ArrayLike<unknown>;
    }>) {
      if (child.nodeType === 3) out += child.textContent ?? "";
      else walk(child);
    }
  };
  walk(root);
  return out;
}

export type LocateResult =
  | {
      ok: true;
      startOffset: number;
      endOffset: number;
      text: string;
      prefix: string;
      suffix: string;
    }
  | { ok: false; reason: "not-found" | "ambiguous" | "empty"; candidates: number };

export interface LocateHint {
  /** Approximate position of the highlight in the document, 0..1. */
  fraction: number;
}

// Whitespace never has to match: the reader may add line breaks between blocks
// that Karakeep's text has none for, or collapse runs Karakeep keeps.
const IGNORED = /[\s­​-‍⁠﻿]/;

/** `text` with ignored characters removed, and the raw index of each kept one. */
function squeeze(raw: string): { text: string; map: number[] } {
  let text = "";
  const map: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;
    if (IGNORED.test(ch)) continue;
    text += ch;
    map.push(i);
  }
  return { text, map };
}

/**
 * Finds a Readest highlight's quote in Karakeep's text and returns Karakeep
 * offsets for it. Never guesses: a quote that is missing, or repeated with no
 * hint that clearly picks one occurrence, is reported as a failure.
 */
export function locate(fullText: string, quote: string, hint?: LocateHint): LocateResult {
  const needle = squeeze(quote).text;
  if (!needle) return { ok: false, reason: "empty", candidates: 0 };
  const hay = squeeze(fullText);

  const starts: number[] = [];
  for (let i = hay.text.indexOf(needle); i !== -1; i = hay.text.indexOf(needle, i + 1)) {
    starts.push(i);
  }
  if (starts.length === 0) return { ok: false, reason: "not-found", candidates: 0 };

  let chosen = starts[0] as number;
  if (starts.length > 1) {
    const picked = hint ? nearest(starts, hay.map, fullText.length, hint.fraction) : undefined;
    if (picked === undefined) return { ok: false, reason: "ambiguous", candidates: starts.length };
    chosen = picked;
  }

  const startOffset = hay.map[chosen] as number;
  const endOffset = (hay.map[chosen + needle.length - 1] as number) + 1;
  return {
    ok: true,
    startOffset,
    endOffset,
    text: fullText.slice(startOffset, endOffset),
    prefix: fullText.slice(Math.max(0, startOffset - CONTEXT_LENGTH), startOffset),
    suffix: fullText.slice(endOffset, endOffset + CONTEXT_LENGTH),
  };
}

function nearest(
  starts: number[],
  map: number[],
  length: number,
  fraction: number,
): number | undefined {
  const ranked = starts
    .map((s) => ({ s, d: Math.abs((map[s] as number) / length - fraction) }))
    .sort((a, b) => a.d - b.d);
  const [first, second] = ranked;
  if (!first || !second || second.d - first.d < MIN_HINT_SEPARATION) return undefined;
  return first.s;
}
