/**
 * Cheap script-based "is this text already in the target language?" check.
 *
 * Google's free endpoint auto-detects ONE language for the whole joined q of
 * a batch; a mixed batch whose aggregate looks like the target language comes
 * back verbatim (HTTP 200, text === input). Leaving already-target-language
 * units out of the batch keeps the detector honest and avoids useless work.
 * Pure module: no host imports, unit-tested through the bridge tests.
 */

const KANA = /[\u3040-\u30ff\u31f0-\u31ff]/g;
const HANGUL = /[\uac00-\ud7af]/g;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff]/g;

/**
 * Characters that only exist in Simplified (or only in Traditional) Chinese.
 * Used to tell "already zh-CN/zh-TW" apart from text that still needs a
 * Simplified <-> Traditional conversion (Google handles that conversion).
 */
const SIMPLIFIED_ONLY = /[这个们为说时会来对没么东车国语学实发经开关问题见长门风飞马书听写读认识让请谢从众]/g;
const TRADITIONAL_ONLY = /[這個們為說時會來對沒麼東車國語學實發經開關問題見長門風飛馬書聽寫讀認識讓請謝從眾]/g;

function count(text: string, pattern: RegExp): number {
  return (text.match(pattern) || []).length;
}

function ratio(text: string, pattern: RegExp): number {
  return text.length === 0 ? 0 : count(text, pattern) / text.length;
}

export function isLikelyTargetLanguage(text: string, targetLanguage: string): boolean {
  const target = (targetLanguage || "").trim().toLowerCase();
  const compact = text.replace(/\s+/g, "");
  if (!target || compact.length < 2) return false;

  if (target.startsWith("zh")) {
    // Japanese uses Han characters too; kana marks it as not-Chinese. Korean
    // is Hangul-dominant. Never swallow a Japanese/Korean paragraph here.
    if (ratio(compact, KANA) > 0.05) return false;
    if (ratio(compact, HANGUL) > 0.05) return false;
    if (ratio(compact, HAN) <= 0.3) return false;
    const hant = /^zh-(tw|hk|mo)/.test(target) || target.endsWith("-hant");
    if (hant) return count(compact, SIMPLIFIED_ONLY) === 0;
    return count(compact, TRADITIONAL_ONLY) === 0;
  }
  if (target.startsWith("ja")) {
    return ratio(compact, KANA) > 0.2;
  }
  if (target.startsWith("ko")) {
    return ratio(compact, HANGUL) > 0.3;
  }
  return false;
}
