import type { Flashcard } from "../../types/aexus";
import { splitClozes, type ClozePart } from "../common/clozeText";

export function headingKey(text: string): string {
  return text.trim()
    .replace(/\s*\(\d+\/\d+\)\s*$/u, "")
    .replace(/(?:(?:\.\.\.|…)\s*)+$/u, "")
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase();
}

export function headingDuplicates(heading: string, body: string): boolean {
  const first = headingKey(heading), second = headingKey(body);
  return !!first && !!second && (second === first || second.startsWith(first));
}

function plain(text: string): string {
  return splitClozes(text).map(part => part.text).join("");
}

/** Match the native prompt without repeating a list title above the same question. */
export function frontPrompt(card: Flashcard): string {
  const title = card.frontTitle.trim();
  const truncated = /(?:\.\.\.|…)$/u.test(title);
  let prompt = card.questionMode === "titleToContent"
    ? title && !(truncated && card.frontPrompt.length > title.length) ? card.frontTitle : card.frontPrompt
    : card.frontPrompt || card.frontTitle;
  const prefix = prompt.trim().replace(/(?:(?:\.\.\.|…)\s*)+$/u, "");
  if (prefix === prompt.trim() || !prefix) return prompt;
  const body = plain(card.backContent).trim();
  if (body.length <= prefix.length || !body.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())) return prompt;
  let end = prefix.length;
  while (end < body.length) {
    const character = String.fromCodePoint(body.codePointAt(end)!);
    if (!/^[\p{L}\p{N}'’\-]$/u.test(character)) break;
    end += character.length;
  }
  prompt = body.slice(0, end).trim();
  return body.slice(end).trim() ? prompt + "…" : prompt;
}

export function clozeHeading(card: Flashcard, parts: ClozePart[], revealed: boolean): string {
  const body = parts.map(part => part.text).join("");
  const masked = parts.map(part => part.group === undefined ? part.text : "[…]").join("");
  if (!card.frontTitle || headingDuplicates(card.frontTitle, body) || headingDuplicates(card.frontTitle, masked)) return "";
  if (!revealed) {
    const titleLower = card.frontTitle.toLocaleLowerCase();
    const maskedLower = masked.toLocaleLowerCase();
    const leaksHidden = parts.some(part => {
      if (part.group === undefined) return false;
      const ans = part.text.trim().toLocaleLowerCase();
      return ans.length >= 2 && titleLower.includes(ans) && !maskedLower.includes(ans);
    });
    if (leaksHidden) return "";
    return card.frontTitle;
  }
  if (card.frontTitle.includes("{{")) return plain(card.frontTitle);
  if (card.frontTitle.includes("[…]") || card.frontTitle.includes("[...]")) return body.split("\n")[0] || body;
  return card.frontTitle;
}

export function suppressFrontOnBack(prompt: string, answer: string, cloze: boolean, revealed: boolean): boolean {
  return revealed && !cloze && headingDuplicates(prompt, answer) && headingKey(answer).length > headingKey(prompt).length;
}

/** Remove whole repeated paragraphs only. A shared prefix or math delimiter is part of the answer. */
export function answerText(body: string, heading: string, cloze: string, comments: string[]) {
  const omit = new Set(comments.map(text=>text.trim()));
  const hasMath = /\$|\\(?:[([\]]|frac|sum|int|begin\{|end\{)/.test(body);
  if (cloze && !hasMath) for (const line of cloze.split("\n")) omit.add(line.trim());
  const title = headingKey(heading);
  return body.split("\n").map(line=>line.trim()).filter(line =>
    line && !omit.has(line) && (!title || headingKey(line)!==title)
  ).join(hasMath ? "\n" : "\n\n");
}
