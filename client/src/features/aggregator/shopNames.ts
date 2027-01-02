/** The names in the form for 格连商店: one text, a line or a comma between them */

import { splitShopItemNames } from '@/utils/shopItemNames';
export { splitShopItemNames };

/**
 * Replace one exact item token inside a newline/comma-separated shop item list
 * while preserving unrelated lines and avoiding duplicate items.
 */
export function replaceShopItemName(
  rawText: string,
  targetName: string,
  replacementName: string,
): string {
  const target = targetName.trim();
  const replacement = replacementName.trim();
  if (!target || !replacement) return rawText;

  const parts = rawText.split(/([\n,，]+)/);
  const existing = new Set<string>();
  for (let i = 0; i < parts.length; i += 2) {
    const token = parts[i].trim();
    if (token && token !== target) existing.add(token);
  }

  let insertedReplacement = existing.has(replacement);
  const nextParts: string[] = [];

  for (let i = 0; i < parts.length; i += 2) {
    const segment = parts[i];
    const separator = parts[i + 1] ?? '';
    const trimmed = segment.trim();

    if (trimmed === target) {
      if (!insertedReplacement) {
        const leading = segment.match(/^\s*/)?.[0] ?? '';
        const trailing = segment.match(/\s*$/)?.[0] ?? '';
        nextParts.push(`${leading}${replacement}${trailing}`, separator);
        insertedReplacement = true;
      } else {
        // Replacement already exists elsewhere in the list; drop the duplicate token.
        if (!separator && nextParts.length > 0) {
          nextParts.pop();
        }
      }
    } else {
      nextParts.push(segment, separator);
    }
  }

  return nextParts.join('');
}

/**
 * Append a newly captured shop item name on a new line while automatically
 * skipping duplicates that already exist in the draft list.
 */
export function appendShopItemName(
  rawText: string,
  capturedName: string,
): { next: string; added: boolean } {
  const name = capturedName.trim();
  if (!name) return { next: rawText, added: false };
  const existing = splitShopItemNames(rawText);
  if (existing.includes(name)) {
    return { next: rawText, added: false };
  }
  if (!rawText.trim()) {
    return { next: name, added: true };
  }
  if (/\r?\n\s*$/.test(rawText)) {
    return { next: `${rawText.replace(/[ \t]+$/, '')}${name}`, added: true };
  }
  return { next: `${rawText.replace(/[ \t]+$/, '')}\n${name}`, added: true };
}
