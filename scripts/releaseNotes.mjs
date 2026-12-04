/**
 * Release-note formatting helpers shared by scripts/release.mjs.
 *
 * `pnpm release --message` is a single shell argument, so a one-line summary used
 * to arrive as one dense paragraph in the GitHub Release and the in-app updater.
 * These helpers turn such a summary into Markdown bullets, while leaving authored
 * multi-line Markdown alone.
 */

const LIST_OR_BLOCK_RE = /^\s*(#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|\||\$\$)/;
const OPEN_BRACKETS = "（(【[《<";
const CLOSE_BRACKETS = "）)】]》>";
const CHINESE_CLAUSE_SEPARATORS = new Set(["，", "；", ";"]);

/**
 * Splits a one-line summary on top-level clause separators, ignoring separators
 * nested inside brackets (e.g. "（默认连续 15 步，未输出正文）").
 */
export function splitClauses(line) {
  const parts = [];
  let buffer = "";
  let depth = 0;
  for (const char of line) {
    if (OPEN_BRACKETS.includes(char)) depth += 1;
    else if (CLOSE_BRACKETS.includes(char)) depth = Math.max(0, depth - 1);

    if (depth === 0 && CHINESE_CLAUSE_SEPARATORS.has(char)) {
      parts.push(buffer);
      buffer = "";
      continue;
    }
    buffer += char;
  }
  parts.push(buffer);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function stripTrailingPunctuation(text) {
  return text.replace(/[。．.;；]+$/u, "").trim();
}

function bulletizeLine(line) {
  if (LIST_OR_BLOCK_RE.test(line)) return line;
  const clauses = splitClauses(line);
  if (clauses.length < 2) return line;
  return clauses.map((clause) => `- ${stripTrailingPunctuation(clause)}`).join("\n");
}

function normalizeBlock(text) {
  const lines = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""))
    .filter((line, index, all) => {
      const blank = line.trim() === "";
      if (!blank) return true;
      const prevBlank = index > 0 && all[index - 1].trim() === "";
      return !prevBlank;
    });

  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();

  const trimmed = lines.join("\n");
  if (!trimmed) return "";

  const hasStructure = lines.some((line) => LIST_OR_BLOCK_RE.test(line));
  if (hasStructure) return trimmed;

  // A block of plain lines is almost certainly a list written without markers.
  const nonEmpty = lines.filter((line) => line.trim() !== "");
  if (nonEmpty.length < 2) return bulletizeLine(nonEmpty[0] ?? trimmed);
  return nonEmpty.map((line) => `- ${stripTrailingPunctuation(line)}`).join("\n");
}

/**
 * Single decoding step for a `--message` value: real or escaped newlines become
 * `\n`, CRLF is normalized, and the result is trimmed.
 */
export function decodeReleaseMessage(raw) {
  return String(raw ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/\\n/gu, "\n")
    .trim();
}

/**
 * Normalizes release-note text into Markdown suitable for the GitHub Release
 * body and the in-app updater.
 */
export function normalizeReleaseNotes(raw) {
  const text = decodeReleaseMessage(raw);
  if (!text) return "";
  return text.includes("\n") ? normalizeBlock(text) : bulletizeLine(text);
}

/**
 * First meaningful line of the raw summary, used as the commit/tag subject.
 */
export function releaseSubject(raw) {
  const firstLine = decodeReleaseMessage(raw)
    .split("\n")
    .map((line) => line.replace(/^[\s\-*+]+/u, "").trim())
    .find((line) => line.length > 0);
  return firstLine ?? "";
}

/**
 * Remaining lines after the subject line, used as the commit body.
 */
export function releaseBody(raw) {
  const lines = decodeReleaseMessage(raw)
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/u, ""));
  let start = 0;
  while (start < lines.length && lines[start].trim() === "") start += 1;
  start += 1;
  return lines.slice(start).join("\n").trim();
}

/**
 * Parses a summary once into the three consumers' forms: commit subject,
 * commit body, and Markdown notes.
 */
export function parseReleaseMessage(raw) {
  return {
    subject: releaseSubject(raw),
    body: releaseBody(raw),
    notes: normalizeReleaseNotes(raw),
  };
}
