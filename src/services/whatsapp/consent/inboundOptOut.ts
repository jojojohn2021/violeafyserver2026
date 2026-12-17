/**
 * Context-sensitive inbound WhatsApp opt-out keyword matcher.
 * Supports English opt-out commands and Malayalam equivalents.
 */

const EXACT_OR_LEADING_ENGLISH_PATTERNS: RegExp[] = [
  /^stop$/i,
  /^stop\s+(all|messages|marketing|promo|promotions|updates|please)$/i,
  /^unsubscribe$/i,
  /^unsubscribe\s+(me|please|all)$/i,
  /^opt[\s-]*out$/i,
  /^do\s+not\s+message$/i,
  /^remove\s+me$/i,
  /^cancel\s+(subscription|messages|updates)$/i,
];

const MALAYALAM_OPT_OUT_KEYWORDS: string[] = [
  'നിർത്തുക',
  'നിര്‍ത്തുക',
  'സ്റ്റോപ്പ്',
  'വേണ്ട',
  'മെസ്സേജ് വേണ്ട',
  'സന്ദേശം വേണ്ട',
  'അൺസബ്സ്ക്രൈബ്',
];

export interface InboundOptOutMatch {
  isOptOut: boolean;
  matchedKeyword: string | null;
  language: 'en' | 'ml' | null;
}

export function detectInboundOptOutIntent(rawText: string | null | undefined): InboundOptOutMatch {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/[.!?,;:"'()]+$/g, '')
    .replace(/\s+/g, ' ');

  if (!cleaned) {
    return { isOptOut: false, matchedKeyword: null, language: null };
  }

  // Only match concise intent messages (avoid false positives on long support paragraphs)
  if (cleaned.length <= 60) {
    for (const pattern of EXACT_OR_LEADING_ENGLISH_PATTERNS) {
      if (pattern.test(cleaned)) {
        return { isOptOut: true, matchedKeyword: cleaned.toLowerCase(), language: 'en' };
      }
    }
    for (const kw of MALAYALAM_OPT_OUT_KEYWORDS) {
      if (cleaned === kw || cleaned.includes(kw)) {
        return { isOptOut: true, matchedKeyword: kw, language: 'ml' };
      }
    }
  }

  return { isOptOut: false, matchedKeyword: null, language: null };
}
