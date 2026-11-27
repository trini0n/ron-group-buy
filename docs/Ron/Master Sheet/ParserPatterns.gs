/**
 * ParserPatterns.gs - Centralized Pattern Definitions
 *
 * Contains all regex patterns and mappings used for parsing card names.
 * Shared between CardParser.gs and ScryfallAPI.gs.
 *
 * Pattern Structure:
 * - Each pattern array contains objects with: {name, description, regex, priority}
 * - Patterns are ordered by priority (higher numbers = tried first)
 * - Each pattern includes descriptive name for logging
 */

// ============================================================================
// LANGUAGE MAPPING
// ============================================================================

/**
 * Language code normalization map.
 * Maps various language inputs to Scryfall ISO codes.
 *
 * Used by: CardParser.gs → extractLanguage(), ScryfallAPI.gs → normalizeLang()
 */
const LANGUAGE_MAP = {
  en: 'en',
  eng: 'en',
  english: 'en',
  '': 'en',
  es: 'es',
  spa: 'es',
  spanish: 'es',
  fr: 'fr',
  fra: 'fr',
  fre: 'fr',
  french: 'fr',
  de: 'de',
  ger: 'de',
  deu: 'de',
  german: 'de',
  it: 'it',
  ita: 'it',
  italian: 'it',
  pt: 'pt',
  por: 'pt',
  portuguese: 'pt',
  ja: 'ja',
  jp: 'ja',
  jpn: 'ja',
  japanese: 'ja',
  ko: 'ko',
  kor: 'ko',
  korean: 'ko',
  ru: 'ru',
  rus: 'ru',
  russian: 'ru',
  zhs: 'zhs',
  zh: 'zhs',
  cn: 'zhs',
  'chinese (simplified)': 'zhs',
  'simplified chinese': 'zhs',
  zht: 'zht',
  cht: 'zht',
  chinese: 'zht', // Default Chinese to Traditional
  'chinese (traditional)': 'zht',
  'traditional chinese': 'zht'
}

// ============================================================================
// LANGUAGE EXTRACTION PATTERNS
// ============================================================================

/**
 * Patterns for extracting language from card names.
 * Ordered by specificity (most specific first).
 *
 * Used by: CardParser.gs → extractLanguage()
 */
const LANGUAGE_PATTERNS = [
  {
    name: 'Hyphenated Language',
    description: 'Matches " - German", " - French", etc.',
    regex:
      /\s+-\s+((?:Russian|Italian|Japanese|French|German|Spanish|Korean|Portuguese|Chinese(?:\s+(?:Simplified|Traditional))?))(?:\s+FOIL|\s*\(|\s+#|\s*$)/i,
    priority: 3,
    extract: (match) => match[1].trim()
  },
  {
    name: 'Space-Separated Language',
    description: 'Matches " German", " French", etc. - explicit language names only',
    regex:
      /\s+((?:Russian|Italian|Japanese|French|German|Spanish|Korean|Portuguese|Chinese(?:\s+(?:Simplified|Traditional))?))(?:\s+FOIL|\s*\(|\s+#|\s+[A-Z0-9]{2,5}|\s*$)/i,
    priority: 2,
    extract: (match) => match[1].trim()
  },
  {
    name: 'Two-Letter ISO Code',
    description: 'Matches " de", " fr", " ja", etc. - explicit language codes only',
    regex: /\s+(en|es|fr|de|it|pt|ja|ko|ru|zhs|zht|cht)(?:\s+FOIL|\s+\(|\s+#|\s+(?=[A-Z0-9]{2,5}(?:\s|$))|\s*$)/i,
    priority: 1,
    extract: (match) => match[1].trim()
  }
]

// ============================================================================
// COLLECTOR NUMBER EXTRACTION PATTERNS
// ============================================================================

/**
 * Patterns for extracting collector numbers and set codes from card names.
 * Ordered by specificity (most specific first).
 *
 * Used by: CardParser.gs → extractCollectorNumber()
 *
 * Returns: {setCode: string|null, collectorNum: string|null}
 */
const COLLECTOR_PATTERNS = [
  {
    name: 'Bracketed Variant + Set Code + Number',
    description: 'Matches "[Borderless] [CMM] #657", "[Extended Art] [MH3] #385", etc.',
    regex:
      /\[((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|regular(?:\s*art)?|holo)(?:\s*foil)?)\]\s*\[([A-Z0-9]{2,5})\]\s*#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 11,
    extract: (match, codeSet) => {
      const variantText = match[1]
      const code = match[2].toUpperCase()
      const num = match[3]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Bracketed Set Code + Number',
    description: 'Matches "[FUT] #80", "[PUMA] #U40", "[SLD] #1012a", etc.',
    regex: /\[([A-Z0-9]{2,5})\]\s*#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 10,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const num = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num }
      }
      return null
    }
  },
  {
    name: 'Bracketed Set Code Only',
    description: 'Matches "[FUT]", "[ONS]", etc. at end of string',
    regex: /\[([A-Z0-9]{2,5})\]\s*$/i,
    priority: 9,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: null }
      }
      return null
    }
  },
  {
    name: 'Parenthetical Set Code with Variant and Number',
    description: 'Matches "(FIN) Borderless #385", "(EOE) Extended Art #325", etc.',
    regex:
      /\(([A-Z0-9]{2,5})\)\s+((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|regular(?:\s*art)?|holo)(?:\s*foil)?)\s+#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 9,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const variantText = match[2]
      const num = match[3]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Parenthetical Set Code with Variant (No Number)',
    description: 'Matches "(FIN) Borderless", "(EOE) Regular Art", etc.',
    regex:
      /\(([A-Z0-9]{2,5})\)\s+((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|regular(?:\s*art)?|holo)(?:\s*foil)?)\b/i,
    priority: 8,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const variantText = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: null, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Parenthetical Set Code with Number',
    description: 'Matches "(SLD) #1818", "(J25) #4", etc.',
    regex: /\(([A-Z0-9]{2,5})\)\s+#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 8,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const num = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num }
      }
      return null
    }
  },
  {
    name: 'Parenthetical Set Code with Variant',
    description: 'Matches "(MH3 Retro Frame)", "(NEO Showcase)", etc. - extracts set code, leaves variant text',
    regex: /\(([A-Z0-9]{2,5})\s+([^)]+)\)\s*$/i,
    priority: 7,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      if (codeSet && codeSet.has(code)) {
        // Return the set code and modify the text to keep the variant part without parens
        return { setCode: code, collectorNum: null, variantText: match[2] }
      }
      return null
    }
  },
  {
    name: 'Parenthetical Set Code',
    description: 'Matches "(MH2)", "(NEO)", etc. at end of string',
    regex: /\(([A-Z0-9]{2,5})\)\s*$/i,
    priority: 6,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: null }
      }
      return null
    }
  },
  {
    name: 'Set Code + Variant + Number (No Hash)',
    description:
      'Matches "MH3 Borderless 356", "MKM borderless 327", "CLB Regular art 676", etc. - extracts set, variant, and number',
    regex:
      /\s+([A-Z0-9]{2,4})\s+((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|regular(?:\s*art)?|holo)(?:\s*foil)?)\s+([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 7,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const variantText = match[2]
      const num = match[3]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Set Code + Variant + Hash + Number',
    description: 'Matches "BRR retro #19", "NEO showcase #503", etc. - extracts set, number, and variant text',
    regex:
      /\s+([A-Z0-9]{2,4})\s+((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|regular(?:\s*art)?|holo)(?:\s*foil)?)\s+#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 6,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const variantText = match[2]
      const num = match[3]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Set Code + Variant (No Number)',
    description: 'Matches "2XM extended art", "NEO borderless", "CMR Extend Art", etc. - extracts set and variant text',
    regex:
      /\s+([A-Z0-9]{2,4})\s+((?:retro(?:\s*frame)?|showcase|borderless|extend(?:ed)?(?:\s*art)?|full\s*art|etched|box\s*topper|regular(?:\s*art)?|holo)(?:\s*foil)?)\s*$/i,
    priority: 6,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const variantText = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: null, variantText: variantText }
      }
      return null
    }
  },
  {
    name: 'Set Code + Hash + Number',
    description: 'Matches "BRR #2", "SLD #589", etc.',
    regex: /\s+([A-Z0-9]{2,4})\s+#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 5,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const num = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num }
      }
      return null
    }
  },
  {
    name: 'Hash + Set Code',
    description: 'Matches "#503 NEO", "#123 MH2", etc.',
    regex: /#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)\s+([A-Z0-9]{2,4})\b/i,
    priority: 5,
    extract: (match, codeSet) => {
      const num = match[1]
      const code = match[2].toUpperCase()
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num }
      }
      return null
    }
  },
  {
    name: 'Hash Only',
    description: 'Matches "#334", "#U40", "#1012a", etc.',
    regex: /#\s*([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 4,
    extract: (match) => {
      return { setCode: null, collectorNum: match[1] }
    }
  },
  {
    name: 'Set Code + Number',
    description: 'Matches "NEO 503", "MH2 123", etc.',
    regex: /\b([A-Z0-9]{2,4})\s+([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)/i,
    priority: 3,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      const num = match[2]
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: num }
      }
      return null
    }
  },
  {
    name: 'Set Code Only',
    description: 'Matches standalone "ZEN", "NEO", etc. as complete word at end',
    regex: /\s+([A-Z0-9]{2,4})$/i,
    priority: 2,
    extract: (match, codeSet) => {
      const code = match[1].toUpperCase()
      if (codeSet && codeSet.has(code)) {
        return { setCode: code, collectorNum: null }
      }
      return null
    }
  },
  {
    name: 'Number Only',
    description: 'Matches standalone "308", "123", etc. as complete word at end',
    regex: /\s+([A-Za-z]?\d+[A-Za-z]?(?:-\d+)*★?)$/i,
    priority: 1,
    extract: (match) => {
      return { setCode: null, collectorNum: match[1] }
    }
  }
]

// ============================================================================
// VERBOSE SET NAME EXTRACTION PATTERNS
// ============================================================================

/**
 * Pattern for extracting verbose set names from card names.
 * Matches set names from ValidSets sheet.
 *
 * Used by: CardParser.gs → extractVerboseSetName()
 *
 * Note: This doesn't use regex - it matches against verboseToCode map directly.
 * Included here for completeness and documentation.
 */
const SET_NAME_PATTERN = {
  name: 'Verbose Set Name',
  description: 'Matches full set names like "Kamigawa: Neon Dynasty", "Modern Horizons 2", etc.',
  matchStrategy: 'EXACT_MATCH_FROM_MAP',
  extract: (text, verboseToCode) => {
    // Try to find verbose set name in text
    const lowerText = text.toLowerCase()

    for (const [verbose, code] of Object.entries(verboseToCode)) {
      const lowerVerbose = verbose.toLowerCase()
      if (lowerText.includes(lowerVerbose)) {
        return { verboseName: verbose, setCode: code }
      }
    }

    return null
  }
}

// ============================================================================
// VARIANT EXTRACTION PATTERNS
// ============================================================================

/**
 * Patterns for detecting variant card types.
 * Each pattern checks for specific variant keywords.
 *
 * Used by: CardParser.gs → extractVariants()
 *
 * Returns: Object with boolean flags for each variant type
 */
const VARIANT_PATTERNS = [
  {
    name: 'Extended Art',
    description: 'Detects "Extended Art", "Extend Art", "Extended", or "Extend" variants',
    regex: /\bextend(?:ed)?(?:\s*art)?\b/i,
    priority: 6,
    flag: 'isExtendedArt'
  },
  {
    name: 'Borderless',
    description: 'Detects "Borderless" variants',
    regex: /borderless/i,
    priority: 5,
    flag: 'isBorderless'
  },
  {
    name: 'Full Art',
    description: 'Detects "Full Art" variants',
    regex: /full\s*art/i,
    priority: 4,
    flag: 'isFullArt'
  },
  {
    name: 'Showcase',
    description: 'Detects "Showcase" variants',
    regex: /showcase/i,
    priority: 3,
    flag: 'isShowcase'
  },
  {
    name: 'Retro',
    description: 'Detects "Retro", "Retro Frame", "OLD FRAME", or "old frame" variants',
    regex: /(?:retro(?:\s*frame)?|old\s+frame)/i,
    priority: 2,
    flag: 'isRetro'
  },
  {
    name: 'Etched',
    description: 'Detects "Etched" or "Etched Foil" variants',
    regex: /etched(?:\s*foil)?/i,
    priority: 1,
    flag: 'isEtched'
  }
]

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Normalize language input using LANGUAGE_MAP.
 * @param {string} lang - Language input (full name, ISO code, etc.)
 * @returns {string} Normalized ISO language code
 */
function normalizeLanguage(lang) {
  const key = (lang || 'en').toString().trim().toLowerCase()
  return LANGUAGE_MAP[key] || 'en'
}

/**
 * Check if a language code is valid.
 * @param {string} lang - Language code to validate
 * @returns {boolean} True if language code exists in LANGUAGE_MAP values
 */
function isValidLanguageCode(lang) {
  const validCodes = new Set(Object.values(LANGUAGE_MAP))
  return validCodes.has(lang)
}
