// Does a sentence an agent wrote say anything? (real)
//
// Shared by the opt-out reasons (orchestrator/warning-routing.ts) and the
// free-text fields of a stimulus contract (schemas.ts), so both refuse the same
// filler. It is a word check: it stops filler, not a wrong reason in good words.
import { informativeWords, isMeaningfulExemptReason } from './schemas-v3.ts';

export const MIN_OPT_OUT_REASON_CHARS = 15;

/**
 * Words that claim a finding is fine, or only repeat what the flag says ("the
 * check reads the same value"), without saying why. "never", "changes" and
 * "nothing" are left out on purpose: they state the rule of a read that must
 * not change anything.
 */
const HOLLOW_OPT_OUT_WORDS = new Set(
  (
    'intentional intentionally intended deliberate deliberately expected expectation false positive behavior behaviour design works working ' +
    'required requires require necessary check checks checked flag flagged warning warnings ignore ignored safe opt out blocked blocking block ' +
    'clarification clarifications case cases ready unavoidable possible impossible bilerek kasitli beklenen gerekli uyari blokeli ' +
    // What a repeated read or a blocked case looks like, in general words.
    'read reads reading reread rereads rereading twice two second time times again repeat repeats repeated double both same identical equal value ' +
    'values assert asserts asserted assertion assertions compare compares compared comparison verify verifies verified verifying verification ' +
    'validate validated validation purpose purposely purposefully designed because since due therefore missing lack lacks lacking absent ' +
    'unavailable unknown unclear undefined undocumented unspecified information info detail details wait waits waiting pending answer answered ' +
    'cannot can could will would should must may might does don doesn didn isn wasn won wouldn couldn currently now yet until still also when ' +
    'while where which what why how who get gets got gives there these those their them they into about over without within ' +
    'okuma oku okunur okunuyor iki ikinci kez kere defa tekrar tekrarli ayni değer değeri değerler kontrol çünkü eksik amaçli bilinçli ' +
    'davraniş doğrulama doğrulanamaz doğrulanamiyor bilinmiyor bekliyor bekleniyor bilgi cevap yanit için kadar'
  ).split(' '),
);

/** A letter word of at least three characters that is no repeated-character filler such as "aaaaaaaa" or "abababab". */
function isRealWord(word: string): boolean {
  if (!/\p{L}/u.test(word)) return false;
  const chars = [...word];
  if (chars.length < 3 || /^(.{1,4})\1{2,}$/u.test(word)) return false;
  // Long words repeat letters, so more than four different ones are never asked for.
  return new Set(chars).size >= (chars.length === 3 ? 2 : Math.min(4, Math.max(3, Math.ceil(chars.length / 3))));
}

/** Why a reason explains nothing, or null when it does. */
export function optOutReasonProblem(reason: unknown): string | null {
  if (typeof reason !== 'string' || reason.trim() === '') return 'it gives no reason';
  // Characters a reader cannot see would let a reason look longer, or other, than it is.
  if (/[^\P{Cc}\t\r\n]|\p{Cf}/u.test(reason)) return 'its reason contains control or invisible characters';
  const clean = reason.replace(/\s+/gu, ' ').trim();
  if (clean.length < MIN_OPT_OUT_REASON_CHARS) return `its reason is shorter than ${MIN_OPT_OUT_REASON_CHARS} characters`;
  const words = informativeWords(clean).filter((word) => isRealWord(word) && !HOLLOW_OPT_OUT_WORDS.has(word));
  if (!isMeaningfulExemptReason(clean) || words.length < 2) {
    return 'its reason is generic and names nothing from the rule';
  }
  return null;
}
