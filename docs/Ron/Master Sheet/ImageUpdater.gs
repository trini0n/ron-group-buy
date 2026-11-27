/**
 * ImageUpdater.gs - Reprint Image Update Workflow
 *
 * Updates Ron Print (vendor image URL) for existing Library entries
 * when the vendor reprints a card with a new/updated photo.
 *
 * Uses a dedicated "Reprints" sheet as input:
 * - User pastes card text (with embedded image links) into Col A
 * - User specifies Finish (Normal/Holo/Foil) in Col B
 * - Script parses, matches against the corresponding Library sheet,
 *   finds the entry with the highest serial number, and updates Ron Print
 *
 * Dependencies:
 *   Code.gs (CONFIG, logMessage)
 *   CardParser.gs (buildSetMappings)
 *   ParserPatterns.gs (COLLECTOR_PATTERNS, LANGUAGE_PATTERNS, LANGUAGE_MAP)
 *   GooglePhotosUrl.gs (convertHyperlinkToDirectUrl)
 */

// ============================================================================
// CONFIGURATION
// ============================================================================

const REPRINT_CONFIG = {
  SHEET_NAME: 'Reprints',

  // Column layout for the Reprints sheet (0-indexed)
  COLS: {
    CARD_NAME: 0,     // A - Raw card text (with embedded hyperlink)
    FINISH: 1,        // B - Normal, Holo, or Foil
    CLEAN_NAME: 2,    // C - Parsed clean name
    SET_CODE: 3,      // D - Parsed set code
    COLLECTOR_NUM: 4, // E - Parsed collector number
    LANGUAGE: 5,      // F - Parsed language (default: en)
    IMAGE_URL: 6,     // G - Extracted image URL
    STATUS: 7,        // H - Processing status
    MATCH_INFO: 8     // I - Match details
  },

  HEADERS: [
    'Card Name',
    'Finish',
    'Clean Name',
    'Set Code',
    'Collector #',
    'Language',
    'Image URL',
    'Status',
    'Match Info'
  ],

  // Finish → Library sheet mapping
  FINISH_TO_LIBRARY: {
    NORMAL: 'Normal Library',
    HOLO: 'Holo Library',
    FOIL: 'Foil Library'
  },

  // Valid finish values
  VALID_FINISHES: ['NORMAL', 'HOLO', 'FOIL']
}

// ============================================================================
// MAIN WORKFLOW
// ============================================================================

/**
 * Main entry point: Parse ALL rows in the Reprints sheet, match against Library,
 * preview changes, and update Ron Print on confirmation.
 */
function parseAndUpdateReprintImages() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const reprintsSheet = ensureReprintsSheet(ss)
  const lastRow = reprintsSheet.getLastRow()

  if (lastRow < 2) {
    ui.alert(
      'No Data',
      'The "Reprints" sheet has no data rows.\n\n' +
        'Paste card entries into column A and set the Finish in column B (Normal, Holo, or Foil).',
      ui.ButtonSet.OK
    )
    return
  }

  // All data rows: 2 through lastRow
  const rowNumbers = []
  for (let r = 2; r <= lastRow; r++) {
    rowNumbers.push(r)
  }

  processReprintRows(ss, reprintsSheet, rowNumbers)
}

/**
 * Entry point for selected rows: Parse and update only the currently selected
 * row(s) in the Reprints sheet. Works with a single selected row or a
 * highlighted block/range of rows.
 */
function parseAndUpdateReprintImagesFromSelection() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const activeSheet = ss.getActiveSheet()

  // Must be on the Reprints sheet
  if (activeSheet.getName() !== REPRINT_CONFIG.SHEET_NAME) {
    ui.alert(
      'Wrong Sheet',
      `Please select rows in the "${REPRINT_CONFIG.SHEET_NAME}" sheet first.`,
      ui.ButtonSet.OK
    )
    return
  }

  const reprintsSheet = activeSheet
  const selection = reprintsSheet.getActiveRange()

  if (!selection) {
    ui.alert('No Selection', 'Please select one or more rows first.', ui.ButtonSet.OK)
    return
  }

  const startRow = selection.getRow()
  const endRow = startRow + selection.getNumRows() - 1

  // Don't include header row
  const firstDataRow = Math.max(startRow, 2)

  if (firstDataRow > endRow) {
    ui.alert('Invalid Selection', 'Please select data rows (not the header).', ui.ButtonSet.OK)
    return
  }

  // Build row number list from selection
  const rowNumbers = []
  for (let r = firstDataRow; r <= endRow; r++) {
    rowNumbers.push(r)
  }

  // Clear previous status/match info for selected rows so they can be reprocessed
  for (const r of rowNumbers) {
    reprintsSheet.getRange(r, REPRINT_CONFIG.COLS.STATUS + 1).setValue('')
    reprintsSheet.getRange(r, REPRINT_CONFIG.COLS.MATCH_INFO + 1).setValue('')
  }

  processReprintRows(ss, reprintsSheet, rowNumbers)
}

// ============================================================================
// CORE PROCESSING
// ============================================================================

/**
 * Shared core: Parse the given rows, match against Library, preview, and update.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - The spreadsheet
 * @param {GoogleAppsScript.Spreadsheet.Sheet} reprintsSheet - The Reprints sheet
 * @param {number[]} rowNumbers - 1-indexed row numbers to process
 */
function processReprintRows(ss, reprintsSheet, rowNumbers) {
  const ui = SpreadsheetApp.getUi()

  // 1. Load ValidSets for pattern matching
  const validSheet = ss.getSheetByName('ValidSets')
  if (!validSheet) {
    ui.alert(
      'Error',
      'ValidSets sheet not found. Run "Update Valid Sets from Scryfall" first.',
      ui.ButtonSet.OK
    )
    return
  }
  const { codeSet } = buildSetMappings(validSheet)

  // 2. Parse each row
  const candidates = []
  const parseErrors = []

  for (const rowNum of rowNumbers) {
    const rawValues = reprintsSheet.getRange(rowNum, 1, 1, REPRINT_CONFIG.HEADERS.length).getValues()[0]

    const cardText = (rawValues[REPRINT_CONFIG.COLS.CARD_NAME] || '').toString().trim()
    const finishRaw = (rawValues[REPRINT_CONFIG.COLS.FINISH] || '').toString().trim().toUpperCase()

    // Skip empty rows
    if (!cardText) continue

    // Validate finish
    if (!REPRINT_CONFIG.VALID_FINISHES.includes(finishRaw)) {
      parseErrors.push({
        row: rowNum,
        error: `Invalid Finish: "${rawValues[REPRINT_CONFIG.COLS.FINISH]}". Use Normal, Holo, or Foil.`
      })
      continue
    }

    // Check if parsed columns are already populated (from a prior parse run)
    const existingSetCode = (rawValues[REPRINT_CONFIG.COLS.SET_CODE] || '').toString().trim()
    const existingImageUrl = (rawValues[REPRINT_CONFIG.COLS.IMAGE_URL] || '').toString().trim()

    let cleanName, setCode, collectorNum, language, imageUrl

    if (existingSetCode && existingImageUrl) {
      // Columns C–G already have data — read directly, skip re-parsing
      cleanName = (rawValues[REPRINT_CONFIG.COLS.CLEAN_NAME] || '').toString().trim() || cardText
      setCode = existingSetCode
      collectorNum = (rawValues[REPRINT_CONFIG.COLS.COLLECTOR_NUM] || '').toString().trim()
      language = (rawValues[REPRINT_CONFIG.COLS.LANGUAGE] || '').toString().trim() || 'en'
      imageUrl = existingImageUrl
    } else {
      // Parsed columns are empty — parse from card text as before
      const parsed = parseReprintCardText(cardText, codeSet)

      // Extract hyperlink from rich text
      const richTextValues = reprintsSheet.getRange(rowNum, 1, 1, 1).getRichTextValues()
      imageUrl = ''
      if (richTextValues[0][0]) {
        const linkUrl = richTextValues[0][0].getLinkUrl()
        if (linkUrl) {
          imageUrl = convertHyperlinkToDirectUrl(linkUrl)
        }
      }

      cleanName = parsed.cleanName
      setCode = parsed.setCode
      collectorNum = parsed.collectorNum || ''
      language = parsed.language || 'en'
    }

    if (!setCode) {
      parseErrors.push({ row: rowNum, error: `Could not parse set code from: "${cardText}"` })
      continue
    }

    if (!imageUrl) {
      parseErrors.push({ row: rowNum, error: `No image hyperlink found in: "${cardText}"` })
      continue
    }

    candidates.push({
      row: rowNum,
      cardText: cardText,
      finish: finishRaw,
      cleanName: cleanName,
      setCode: setCode,
      collectorNum: collectorNum,
      language: language,
      imageUrl: imageUrl
    })
  }

  // Write parsed data back to Reprints sheet
  writeParsedData(reprintsSheet, candidates, parseErrors)

  if (candidates.length === 0) {
    const errorMsg = parseErrors.length > 0
      ? `\n\nErrors:\n${parseErrors.slice(0, 10).map(e => `Row ${e.row}: ${e.error}`).join('\n')}`
      : ''
    ui.alert(
      'No Valid Candidates',
      `No cards could be parsed for image updates.${errorMsg}`,
      ui.ButtonSet.OK
    )
    return
  }

  // 3. Match against Library sheets
  const updates = []
  const notFound = []

  // Group candidates by finish to minimize sheet reads
  const byFinish = {}
  for (const c of candidates) {
    if (!byFinish[c.finish]) byFinish[c.finish] = []
    byFinish[c.finish].push(c)
  }

  for (const [finish, cards] of Object.entries(byFinish)) {
    const libraryName = REPRINT_CONFIG.FINISH_TO_LIBRARY[finish]
    const librarySheet = ss.getSheetByName(libraryName)

    if (!librarySheet) {
      for (const c of cards) {
        notFound.push({ ...c, reason: `Library sheet "${libraryName}" not found` })
      }
      continue
    }

    // Read library data and find Ron Print column dynamically
    const libData = librarySheet.getDataRange().getValues()
    const ronPrintCol = findColumnByHeader(libData[0], 'Ron Print')
    const setCol = findColumnByHeader(libData[0], 'Set')
    const collectorCol = findColumnByHeader(libData[0], 'Collector #')
    const langCol = findColumnByHeader(libData[0], 'Language')
    const serialCol = findColumnByHeader(libData[0], 'Serial')
    const cardNameCol = findColumnByHeader(libData[0], 'Card Name')

    if (ronPrintCol === -1 || setCol === -1 || collectorCol === -1) {
      for (const c of cards) {
        notFound.push({ ...c, reason: `Required columns not found in "${libraryName}"` })
      }
      continue
    }

    // Build index: SET|COLLECTOR#|LANG → [{row, serial, cardName, currentImage}]
    const libIndex = new Map()
    for (let i = 1; i < libData.length; i++) {
      const key = buildReprintMatchKey(
        libData[i][setCol],
        libData[i][collectorCol],
        langCol !== -1 ? libData[i][langCol] : 'en'
      )
      if (!libIndex.has(key)) libIndex.set(key, [])
      libIndex.get(key).push({
        row: i + 1,
        serial: (libData[i][serialCol] || '').toString(),
        cardName: (libData[i][cardNameCol] || '').toString(),
        currentImage: ronPrintCol !== -1 ? (libData[i][ronPrintCol] || '').toString() : ''
      })
    }

    // Match each candidate
    for (const c of cards) {
      const key = buildReprintMatchKey(c.setCode, c.collectorNum, c.language)
      const matches = libIndex.get(key)

      if (!matches || matches.length === 0) {
        notFound.push({ ...c, reason: 'No matching card in Library' })
        continue
      }

      // Find match with highest serial number
      const best = findHighestSerial(matches)

      updates.push({
        ...c,
        librarySheet: libraryName,
        libraryRow: best.row,
        matchedSerial: best.serial,
        matchedName: best.cardName,
        oldImage: best.currentImage,
        ronPrintCol: ronPrintCol + 1, // 1-indexed for getRange
        duplicateCount: matches.length
      })
    }
  }

  // Write match info to Reprints sheet
  writeMatchInfo(reprintsSheet, updates, notFound)

  // 4. Preview and confirm
  if (updates.length === 0) {
    const notFoundMsg = notFound.length > 0
      ? `\n\n${notFound.length} card(s) not found:\n` +
        notFound.slice(0, 10).map(n => `• ${n.cardText} — ${n.reason}`).join('\n')
      : ''
    ui.alert('No Updates', `No matching Library entries found.${notFoundMsg}`, ui.ButtonSet.OK)
    return
  }

  const previewLines = updates.slice(0, 15).map(u => {
    const dupNote = u.duplicateCount > 1 ? ` (${u.duplicateCount} dupes, updating ${u.matchedSerial})` : ''
    const imgNote = u.oldImage ? '(replacing existing)' : '(new image)'
    return `• ${u.matchedName} [${u.setCode} #${u.collectorNum}] ${u.matchedSerial} ${imgNote}${dupNote}`
  }).join('\n')

  const rowLabel = rowNumbers.length === 1 ? `Row ${rowNumbers[0]}` : `${rowNumbers.length} row(s)`
  const confirm = ui.alert(
    'Update Reprint Images',
    `Processing ${rowLabel} — found ${updates.length} card(s) to update:\n\n` +
      previewLines +
      (updates.length > 15 ? `\n... and ${updates.length - 15} more` : '') +
      (notFound.length > 0 ? `\n\n${notFound.length} card(s) not found.` : '') +
      '\n\nUpdate Ron Print column for these cards?',
    ui.ButtonSet.YES_NO
  )

  if (confirm !== ui.Button.YES) return

  // 5. Apply updates
  let updatedCount = 0
  let errorCount = 0

  for (const u of updates) {
    try {
      const librarySheet = ss.getSheetByName(u.librarySheet)
      librarySheet.getRange(u.libraryRow, u.ronPrintCol).setValue(u.imageUrl)

      // Update status in Reprints sheet
      reprintsSheet.getRange(u.row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('UPDATED')

      // Log the change
      logMessage(
        'IMAGE_UPDATED',
        u.row,
        u.matchedSerial,
        `Reprint image updated: ${u.matchedName} [${u.setCode} #${u.collectorNum}] in ${u.librarySheet}`,
        u.oldImage ? `Previous: ${u.oldImage.substring(0, 60)}...` : 'No previous image'
      )

      updatedCount++
    } catch (error) {
      errorCount++
      reprintsSheet.getRange(u.row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('ERROR')
      reprintsSheet.getRange(u.row, REPRINT_CONFIG.COLS.MATCH_INFO + 1).setValue(`Error: ${error.message}`)
      Logger.log(`Error updating ${u.matchedSerial} in ${u.librarySheet}: ${error.message}`)
    }
  }

  ui.alert(
    'Update Complete',
    `✅ Updated ${updatedCount} image(s).\n` +
      (errorCount > 0 ? `⚠️ ${errorCount} error(s) — check Reprints sheet.\n` : '') +
      (notFound.length > 0 ? `${notFound.length} card(s) not found.\n` : '') +
      '\nSee Status and Match Info columns in the Reprints sheet for details.',
    ui.ButtonSet.OK
  )
}

// ============================================================================
// SHEET MANAGEMENT
// ============================================================================

/**
 * Ensures the Reprints sheet exists with correct headers.
 * Creates it if it doesn't exist.
 *
 * @param {GoogleAppsScript.Spreadsheet.Spreadsheet} ss - The spreadsheet
 * @returns {GoogleAppsScript.Spreadsheet.Sheet} The Reprints sheet
 */
function ensureReprintsSheet(ss) {
  let sheet = ss.getSheetByName(REPRINT_CONFIG.SHEET_NAME)

  if (!sheet) {
    sheet = ss.insertSheet(REPRINT_CONFIG.SHEET_NAME)
    Logger.log(`Created "${REPRINT_CONFIG.SHEET_NAME}" sheet`)

    // Write headers
    const headerRange = sheet.getRange(1, 1, 1, REPRINT_CONFIG.HEADERS.length)
    headerRange.setValues([REPRINT_CONFIG.HEADERS])
    headerRange.setFontWeight('bold')
    headerRange.setBackground('#4a86c8')
    headerRange.setFontColor('#ffffff')

    // Set column widths
    sheet.setColumnWidth(1, 300) // Card Name
    sheet.setColumnWidth(2, 80)  // Finish
    sheet.setColumnWidth(3, 200) // Clean Name
    sheet.setColumnWidth(4, 70)  // Set Code
    sheet.setColumnWidth(5, 90)  // Collector #
    sheet.setColumnWidth(6, 80)  // Language
    sheet.setColumnWidth(7, 300) // Image URL
    sheet.setColumnWidth(8, 100) // Status
    sheet.setColumnWidth(9, 250) // Match Info

    // Add data validation for Finish column (B)
    const finishRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(['Normal', 'Holo', 'Foil'], true)
      .setAllowInvalid(false)
      .setHelpText('Select the card finish: Normal, Holo, or Foil')
      .build()
    sheet.getRange('B2:B1000').setDataValidation(finishRule)

    // Freeze header row
    sheet.setFrozenRows(1)

    Logger.log(`Configured "${REPRINT_CONFIG.SHEET_NAME}" sheet with headers and validation`)
  }

  return sheet
}

// ============================================================================
// PARSING
// ============================================================================

/**
 * Parse card text to extract set code, collector number, language, and clean name.
 * Reuses COLLECTOR_PATTERNS and LANGUAGE_PATTERNS from ParserPatterns.gs.
 *
 * @param {string} cardText - Raw card text (e.g., "Indatha Triome [IKO] #309")
 * @param {Set<string>} codeSet - Valid set codes from ValidSets sheet
 * @returns {{cleanName: string, setCode: string|null, collectorNum: string|null, language: string}}
 */
function parseReprintCardText(cardText, codeSet) {
  let text = cardText.trim()
  let setCode = null
  let collectorNum = null
  let language = 'en'

  // Extract bracketed language codes (e.g., [JA], [EN], [DE])
  // BUT only if the bracketed code is NOT a valid set code. Codes like
  // FRA, ITA, RUS exist in both LANGUAGE_MAP and as Scryfall set codes.
  // When they appear in a set-code context (e.g., "[FRA] #302"), they
  // must be treated as set codes, not languages.
  for (const bracketedLangMatch of text.matchAll(/\[([A-Za-z]{2,3})\]/g)) {
    const code = bracketedLangMatch[1].toLowerCase()
    const codeUpper = bracketedLangMatch[1].toUpperCase()
    if (LANGUAGE_MAP[code] && !(codeSet && codeSet.has(codeUpper))) {
      language = LANGUAGE_MAP[code]
      text = text.replace(bracketedLangMatch[0], '').trim()
      break
    }
  }

  // Extract language from unbracketed patterns (e.g., "German", "- French", "ja")
  if (language === 'en') {
    for (const pattern of LANGUAGE_PATTERNS) {
      const langMatch = text.match(pattern.regex)
      if (langMatch) {
        const rawLang = pattern.extract(langMatch)
        language = normalizeLanguage(rawLang) || 'en'
        text = text.replace(pattern.regex, ' ').trim()
        break
      }
    }
  }

  // Sort patterns by priority descending (highest first)
  const sortedPatterns = [...COLLECTOR_PATTERNS].sort((a, b) => b.priority - a.priority)

  // Try each collector pattern
  for (const pattern of sortedPatterns) {
    const match = text.match(pattern.regex)
    if (match) {
      const extracted = pattern.extract(match, codeSet)
      if (extracted) {
        setCode = extracted.setCode
        collectorNum = extracted.collectorNum
        // Strip the matched pattern from the text to get clean name
        text = text.replace(match[0], '').trim()
        break
      }
    }
  }

  // Strip trailing finish keywords from clean name (if present)
  text = text.replace(/\s+(Normal|Holo|Foil|Surge|Galaxy|Fracture|Etched)\s*$/i, '').trim()

  return {
    cleanName: text || cardText,
    setCode: setCode,
    collectorNum: collectorNum,
    language: language
  }
}

// ============================================================================
// MATCHING
// ============================================================================

/**
 * Build a 3-part composite match key.
 * @param {string} setCode
 * @param {string|number} collectorNum
 * @param {string} language
 * @returns {string}
 */
function buildReprintMatchKey(setCode, collectorNum, language) {
  return [
    (setCode || '').toString().toUpperCase(),
    (collectorNum || '').toString(),
    (language || 'en').toString().toLowerCase()
  ].join('|')
}

/**
 * From an array of Library matches, find the one with the highest serial number.
 * Serial format: "F-412", "H-100", "N-50", etc.
 *
 * @param {Array<{row: number, serial: string, cardName: string, currentImage: string}>} matches
 * @returns {Object} The match with the highest serial number
 */
function findHighestSerial(matches) {
  if (matches.length === 1) return matches[0]

  let best = matches[0]
  let bestNum = extractSerialNumber(best.serial)

  for (let i = 1; i < matches.length; i++) {
    const num = extractSerialNumber(matches[i].serial)
    if (num > bestNum) {
      best = matches[i]
      bestNum = num
    }
  }

  return best
}

/**
 * Extract the numeric portion from a serial string.
 * "F-412" → 412, "H-1" → 1, "N-50" → 50
 *
 * @param {string} serial
 * @returns {number}
 */
function extractSerialNumber(serial) {
  const match = serial.toString().match(/[A-Z]+-(\d+)/i)
  return match ? parseInt(match[1], 10) : 0
}

/**
 * Dynamically find a column index by header name.
 *
 * @param {Array} headerRow - The first row of data (headers)
 * @param {string} headerName - The header to find
 * @returns {number} 0-indexed column number, or -1 if not found
 */
function findColumnByHeader(headerRow, headerName) {
  const target = headerName.toLowerCase().trim()
  for (let i = 0; i < headerRow.length; i++) {
    if ((headerRow[i] || '').toString().toLowerCase().trim() === target) {
      return i
    }
  }
  return -1
}

// ============================================================================
// OUTPUT HELPERS
// ============================================================================

/**
 * Write parsed data (Clean Name, Set Code, Collector #, Language, Image URL)
 * back to the Reprints sheet for the successfully parsed candidates.
 * Also writes error status for parse failures.
 */
function writeParsedData(sheet, candidates, parseErrors) {
  for (const c of candidates) {
    const row = c.row
    sheet.getRange(row, REPRINT_CONFIG.COLS.CLEAN_NAME + 1).setValue(c.cleanName)
    sheet.getRange(row, REPRINT_CONFIG.COLS.SET_CODE + 1).setValue(c.setCode)
    sheet.getRange(row, REPRINT_CONFIG.COLS.COLLECTOR_NUM + 1).setValue(c.collectorNum)
    sheet.getRange(row, REPRINT_CONFIG.COLS.LANGUAGE + 1).setValue(c.language)
    sheet.getRange(row, REPRINT_CONFIG.COLS.IMAGE_URL + 1).setValue(c.imageUrl)
    sheet.getRange(row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('PARSED')
  }

  for (const e of parseErrors) {
    sheet.getRange(e.row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('ERROR')
    sheet.getRange(e.row, REPRINT_CONFIG.COLS.MATCH_INFO + 1).setValue(e.error)
  }
}

/**
 * Write match information (matched serial, library row, etc.)
 * to the Reprints sheet after Library lookup.
 */
function writeMatchInfo(sheet, updates, notFound) {
  for (const u of updates) {
    const dupNote = u.duplicateCount > 1 ? ` (${u.duplicateCount} copies, highest serial)` : ''
    sheet.getRange(u.row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('MATCHED')
    sheet.getRange(u.row, REPRINT_CONFIG.COLS.MATCH_INFO + 1).setValue(
      `${u.matchedSerial} → ${u.librarySheet} Row ${u.libraryRow}${dupNote}`
    )
  }

  for (const n of notFound) {
    sheet.getRange(n.row, REPRINT_CONFIG.COLS.STATUS + 1).setValue('NOT_FOUND')
    sheet.getRange(n.row, REPRINT_CONFIG.COLS.MATCH_INFO + 1).setValue(n.reason)
  }
}
