/**
 * Code.gs - Main Processing Engine
 *
 * Integrates CardParser with Scryfall API to:
 * - Parse card names from "New Cards (Raw)" sheet
 * - Search Scryfall API for card data
 * - Populate "Library" sheet with enriched data
 *
 * Dependencies: CardParser.gs, ScryfallAPI.gs, ParserPatterns.gs
 */

// ============================================================================
// CONFIGURATION CONSTANTS
// ============================================================================

/**
 * Main configuration object for the Card Library processing system.
 * Contains sheet mappings, column indices, API settings, and status constants.
 *
 * @type {Object}
 * @constant
 */
const CONFIG = {
  // Sheet names - Default pair
  SHEET_RAW: 'New Cards (Raw)',
  SHEET_LIBRARY: 'Library',
  SHEET_LOG: 'Processing Log',

  // Sheet pair mappings (Raw → Library)
  // Allows processing different card type categories
  SHEET_PAIRS: {
    'New Cards (Raw)': 'New Library',
    'New Cards (Normal Raw)': 'Normal Library',
    'New Cards (Holo Raw)': 'Holo Library',
    'New Cards (Foil Raw)': 'Foil Library'
  },

  // Column mappings for Raw sheet (0-indexed)
  // Structure: Flag | Serial | Card Name | Set Code | Card Type | Clean Name | Collector # |
  // Language | Extended Art? | Borderless? | Full Art? | Showcase? | Retro? | Etched? |
  // Flavor Name | Status | Search URL | Hyperlink
  RAW_COLS: {
    FLAG: 0, // A - Flag for ambiguous/not found cards
    SKU: 1, // B - Serial/SKU number
    CARD_NAME: 2, // C - Raw card name text
    SET: 3, // D - Set code
    CARD_TYPE: 4, // E - Card type (Normal, Holo, Foil)
    CLEAN_NAME: 5, // F - Parsed clean card name
    COLLECTOR_NUM: 6, // G - Collector number
    LANGUAGE: 7, // H - Language code
    EXTENDED_ART: 8, // I - Extended Art flag
    BORDERLESS: 9, // J - Borderless flag
    FULL_ART: 10, // K - Full Art flag
    SHOWCASE: 11, // L - Showcase flag
    RETRO: 12, // M - Retro frame flag
    ETCHED: 13, // N - Etched flag
    FLAVOR_NAME: 14, // O - Flavor/alternate name
    STATUS: 15, // P - Parsing status
    SEARCH_URL: 16, // Q - Scryfall search URL for ambiguous cards
    HYPERLINK: 17 // R - Hyperlink extracted from card name
  },

  // Column mappings for Library sheet (0-indexed)
  LIBRARY_COLS: {
    SERIAL: 0, // A - Serial/SKU
    NAMING: 1, // B - Naming formula
    CARD_NAME: 2, // C - Card name
    SET_NAME: 3, // D - Set name
    RETRO: 4, // E - Retro frame
    EXTENDED_ART: 5, // F - Extended art
    SHOWCASE: 6, // G - Showcase
    BORDERLESS: 7, // H - Borderless
    ETCHED: 8, // I - Etched
    FOIL: 9, // J - Foil type
    LANGUAGE: 10, // K - Language
    FLAVOR_NAME: 11, // L - Flavor name
    LINK: 12, // M - Scryfall link
    CARD_TYPE: 13, // N - Card type
    MISPRINT: 14, // O - Misprint flag (boolean — set manually in sheet)
    SET: 15, // P - Set code
    COLLECTOR_NUM: 16, // Q - Collector number
    COLOR: 17, // R - Colors
    COLOR_IDENTITY: 18, // S - Color identity
    TYPE_LINE: 19, // T - Type line
    MANA_COST: 20, // U - Mana cost
    SCRYFALL_ID: 21, // V - Scryfall ID
    CODING: 22, // W - Moxfield Syntax (manual)
    RON_PRINT: 23 // X - Ron Print (vendor image URL)
  },

  // API settings
  API_RATE_LIMIT_MS: 100, // 100ms delay = 10 requests/second (Scryfall limit)
  API_BASE_URL: 'https://api.scryfall.com',
  API_RETRY_ATTEMPTS: 3,
  API_RETRY_DELAY_MS: 1000,

  // Processing settings
  BATCH_SIZE: 500, // Process cards in batches to avoid timeouts
  CHECKPOINT_INTERVAL: 50, // Save progress every N cards

  // Status values
  STATUS: {
    PENDING: 'PENDING',
    PROCESSING: 'PROCESSING',
    CONFIRMED: 'CONFIRMED',
    AMBIGUOUS: 'AMBIGUOUS',
    NOT_FOUND: 'NOT_FOUND',
    ERROR: 'ERROR'
  }
}

// ============================================================================
// HELPER FUNCTIONS - SHEET DETECTION
// ============================================================================

/**
 * Detects the active sheet pair (Raw → Library) based on the user's current sheet.
 * If the current sheet is part of a configured pair, returns that pair.
 * Otherwise returns the default pair.
 *
 * @returns {{rawSheetName: string, librarySheetName: string}} Sheet pair configuration
 */
function getActiveSheetPair() {
  const activeSheet = SpreadsheetApp.getActiveSpreadsheet().getActiveSheet()
  const activeSheetName = activeSheet.getName()

  // Check if active sheet is a Raw sheet
  if (CONFIG.SHEET_PAIRS[activeSheetName]) {
    return {
      rawSheetName: activeSheetName,
      librarySheetName: CONFIG.SHEET_PAIRS[activeSheetName]
    }
  }

  // Check if active sheet is a Library sheet (find corresponding Raw sheet)
  for (const [rawName, libraryName] of Object.entries(CONFIG.SHEET_PAIRS)) {
    if (libraryName === activeSheetName) {
      return {
        rawSheetName: rawName,
        librarySheetName: libraryName
      }
    }
  }

  // Default to primary sheet pair
  return {
    rawSheetName: CONFIG.SHEET_RAW,
    librarySheetName: CONFIG.SHEET_LIBRARY
  }
}

// ============================================================================
// NAME MISMATCH DETECTION
// ============================================================================

/**
 * Check if a raw clean name contains a Scryfall card name (case-insensitive).
 * Handles dual-faced cards by splitting on " // " and checking either face.
 *
 * @param {string} cleanName - The parsed clean name from the Raw sheet (Col F)
 * @param {string} scryfallName - The official card name from Scryfall / Library sheet (Col C)
 * @returns {boolean} True if cleanName contains the scryfallName (or either face of a dual-faced card)
 */
function checkNameContains(cleanName, scryfallName) {
  // Strip punctuation so minor differences (commas, apostrophes, etc.) don't cause false flags
  const normalize = (s) => (s || '').toString().trim().toLowerCase().replace(/[^a-z0-9 /]/g, '')
  const clean = normalize(cleanName)
  const scryfall = normalize(scryfallName)

  // Skip comparison if either name is empty
  if (clean === '' || scryfall === '') return true

  // Direct containment check
  if (clean.includes(scryfall)) return true

  // Dual-faced card handling: split on " // " and check either face
  if (scryfall.includes(' // ')) {
    const faces = scryfall.split(' // ')
    for (const face of faces) {
      if (clean.includes(face.trim())) return true
    }
  }

  return false
}

// ============================================================================
// PARSING FUNCTIONS
// ============================================================================

/**
 * Parse all card names and populate metadata columns in Raw sheet.
 * This should be run FIRST before searching Scryfall.
 * Delegates to splitCardNames() from CardParser.gs.
 *
 * @see CardParser.gs#splitCardNames
 */
function parseAllCardNames() {
  const ui = SpreadsheetApp.getUi()
  const response = ui.alert(
    'Parse Card Names',
    'This will parse all card names and extract metadata (collector numbers, languages, variants) ' +
      'into columns F-P in the New Cards (Raw) sheet.\n\n' +
      'This is STEP 1 and should be run before searching Scryfall.\n\nContinue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) return

  try {
    splitCardNames() // Calls CardParser.gs function

    ui.alert(
      'Parsing Complete',
      'Successfully parsed card names!\n\n' +
        'Review the parsed columns (F-P) in the New Cards (Raw) sheet.\n' +
        'Make any necessary corrections, then run "Search Scryfall" to continue.',
      ui.ButtonSet.OK
    )
  } catch (error) {
    ui.alert('Error', `An error occurred: ${error.message}`, ui.ButtonSet.OK)
    Logger.log(`Error in parseAllCardNames: ${error.stack}`)
  }
}

/**
 * Parse only unparsed card names (rows where Status != "PARSED").
 * Useful for adding new cards without re-parsing existing ones.
 */
function parseUnparsedRows() {
  const ui = SpreadsheetApp.getUi()
  const response = ui.alert(
    'Parse Unparsed Rows',
    'This will parse ONLY rows where Status column (P) is not "PARSED".\n\n' +
      "Use this to parse new cards you've added to the New Cards (Raw) sheet.\n\nContinue?",
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) return

  try {
    splitCardNames() // Already handles incremental parsing with PARSED status

    ui.alert(
      'Parsing Complete',
      'Successfully parsed unparsed card names!\n\n' +
        'Review the parsed columns (F-P) in the New Cards (Raw) sheet.\n' +
        'Make any necessary corrections, then run "Search Scryfall" to continue.',
      ui.ButtonSet.OK
    )
  } catch (error) {
    ui.alert('Error', `An error occurred: ${error.message}`, ui.ButtonSet.OK)
    Logger.log(`Error in parseUnparsedRows: ${error.stack}`)
  }
}

/**
 * Extract hyperlinks from Card Name column (C) to Hyperlink column (R).
 * Works on all rows, including already parsed ones.
 * Useful for extracting Scryfall URLs embedded in card names.
 */
function extractHyperlinks() {
  const ui = SpreadsheetApp.getUi()
  const response = ui.alert(
    'Extract Hyperlinks',
    'This will extract hyperlinks from the Card Name column (C) and place them in column R.\n\n' +
      'This works on all rows, including already parsed ones.\n\nContinue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) return

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet()
    const rawSheet = ss.getSheetByName(CONFIG.SHEET_RAW)

    if (!rawSheet) {
      ui.alert('Error', 'New Cards (Raw) sheet not found.', ui.ButtonSet.OK)
      return
    }

    const lastRow = rawSheet.getLastRow()
    if (lastRow <= 1) {
      ui.alert('No Data', 'No data rows found in the New Cards (Raw) sheet.', ui.ButtonSet.OK)
      return
    }

    const numRows = lastRow - 1 // Exclude header row

    // Read rich text values from column C (Card Name)
    const richTextValues = rawSheet.getRange(2, CONFIG.RAW_COLS.CARD_NAME + 1, numRows, 1).getRichTextValues()

    // Extract hyperlinks
    const hyperlinks = []
    let extractedCount = 0

    for (const richText of richTextValues) {
      let hyperlink = ''

      if (richText[0]) {
        const linkUrl = richText[0].getLinkUrl()
        if (linkUrl) {
          hyperlink = convertHyperlinkToDirectUrl(linkUrl)
          extractedCount++
        }
      }

      hyperlinks.push([hyperlink])
    }

    // Write hyperlinks to column R
    if (hyperlinks.length > 0) {
      rawSheet.getRange(2, CONFIG.RAW_COLS.HYPERLINK + 1, hyperlinks.length, 1).setValues(hyperlinks)
    }

    ui.alert(
      'Extraction Complete',
      `Successfully extracted ${extractedCount} hyperlink(s) from ${numRows} row(s)!\n\n` +
        'Hyperlinks have been placed in column R.',
      ui.ButtonSet.OK
    )

    Logger.log(`Extracted ${extractedCount} hyperlinks from ${numRows} rows`)
  } catch (error) {
    ui.alert('Error', `An error occurred: ${error.message}`, ui.ButtonSet.OK)
    Logger.log(`Error in extractHyperlinks: ${error.stack}`)
  }
}

/**
 * Clear parsed metadata from Raw sheet (columns F-P).
 * Useful for re-parsing cards after fixing source data.
 */
function clearParsedData() {
  const ui = SpreadsheetApp.getUi()
  const response = ui.alert(
    'Clear Parsed Data',
    'This will delete all parsed metadata columns (F-P) in the New Cards (Raw) sheet.\n\nContinue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) return

  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const rawSheet = ss.getSheetByName(CONFIG.SHEET_RAW)

  if (!rawSheet) {
    ui.alert('Error', 'New Cards (Raw) sheet not found.', ui.ButtonSet.OK)
    return
  }

  const lastRow = rawSheet.getLastRow()
  if (lastRow > 1) {
    // Clear columns F through P (11 columns total)
    rawSheet.getRange(2, CONFIG.RAW_COLS.CLEAN_NAME + 1, lastRow - 1, 11).clearContent()
  }

  ui.alert('Success', 'Parsed data cleared.', ui.ButtonSet.OK)
}

// ============================================================================
// SCRYFALL SEARCH FUNCTIONS
// ============================================================================

/**
 * Main processing function - starts the card processing workflow with batching
 */
function startProcessing() {
  const ui = SpreadsheetApp.getUi()
  const sheetPair = getActiveSheetPair()

  // Check if there's a previous run in progress
  const props = PropertiesService.getScriptProperties()
  const lastIndex = props.getProperty('LAST_PROCESSED_INDEX')

  let message =
    `This will search Scryfall for all cards in the "${sheetPair.rawSheetName}" sheet and populate the "${sheetPair.librarySheetName}" sheet.\n\n` +
    'Make sure you have run "Parse Card Names" first!\n\n'

  if (lastIndex) {
    message +=
      `⚠️ Found previous progress: Stopped at row ${parseInt(lastIndex) + 2}.\n` +
      'Choosing YES will continue from where it left off.\n' +
      'To start fresh, click NO and use "Clear Library Sheet" first.\n\n'
  }

  message += 'Continue?'

  const response = ui.alert('Start Scryfall Search', message, ui.ButtonSet.YES_NO)

  if (response !== ui.Button.YES) {
    return
  }

  try {
    initializeSheets(sheetPair.rawSheetName, sheetPair.librarySheetName)
    processCardsBatched(sheetPair.rawSheetName, sheetPair.librarySheetName)
  } catch (error) {
    ui.alert('Error', 'An error occurred: ' + error.message, ui.ButtonSet.OK)
    Logger.log('Error in startProcessing: ' + error.stack)
  }
}

/**
 * Start Scryfall search from the currently selected row onwards
 */
function searchFromCurrentRow() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()
  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)

  if (!rawSheet) {
    ui.alert('Error', `"${sheetPair.rawSheetName}" sheet not found.`, ui.ButtonSet.OK)
    return
  }

  const activeCell = rawSheet.getActiveCell()
  if (!activeCell) {
    ui.alert(
      'No Row Selected',
      `Please select a cell in the "${sheetPair.rawSheetName}" sheet on the row where you want to start searching.`,
      ui.ButtonSet.OK
    )
    return
  }

  const startRow = activeCell.getRow()
  if (startRow < 2) {
    ui.alert('Invalid Row', 'Please select a row with card data (row 2 or later).', ui.ButtonSet.OK)
    return
  }

  const startIndex = startRow - 2 // -2 for header row and 0-indexing

  const response = ui.alert(
    'Search from Current Row',
    `This will search Scryfall starting from row ${startRow} onwards in "${sheetPair.rawSheetName}".\n\n` +
      'Make sure you have parsed these rows first!\n\n' +
      'Note: This will clear any saved progress from previous searches.\n\nContinue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) {
    return
  }

  try {
    const props = PropertiesService.getScriptProperties()
    props.setProperty('LAST_PROCESSED_INDEX', startIndex.toString())

    initializeSheets(sheetPair.rawSheetName, sheetPair.librarySheetName)
    processCardsBatched(sheetPair.rawSheetName, sheetPair.librarySheetName)
  } catch (error) {
    ui.alert('Error', 'An error occurred: ' + error.message, ui.ButtonSet.OK)
    Logger.log('Error in searchFromCurrentRow: ' + error.stack)
  }
}

/**
 * Re-search a single card from the currently selected row in Raw sheet
 */
function researchSingleCard() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const activeSheet = ss.getActiveSheet()
  const sheetPair = getActiveSheetPair()

  if (activeSheet.getName() !== sheetPair.rawSheetName) {
    ui.alert('Wrong Sheet', `Please select a row in the "${sheetPair.rawSheetName}" sheet first.`, ui.ButtonSet.OK)
    return
  }

  const activeRow = activeSheet.getActiveRange().getRow()

  if (activeRow <= 1) {
    ui.alert('Invalid Selection', 'Please select a data row (not the header).', ui.ButtonSet.OK)
    return
  }

  const response = ui.alert(
    'Re-search Single Card',
    `Re-search the card in row ${activeRow} and update "${sheetPair.librarySheetName}" sheet?\n\nThis will use the current parsed data from columns F-P.`,
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) {
    return
  }

  try {
    initializeSheets(sheetPair.rawSheetName, sheetPair.librarySheetName)

    const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
    const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

    const rowData = rawSheet.getRange(activeRow, 1, 1, CONFIG.RAW_COLS.HYPERLINK + 1).getValues()[0]
    const sku = rowData[CONFIG.RAW_COLS.SKU]

    Logger.log(`Re-searching single card at row ${activeRow}, SKU: ${sku}`)

    const result = processCard(rowData, activeRow, false, sheetPair.rawSheetName)
    result.imageUrl = rowData[CONFIG.RAW_COLS.HYPERLINK] || '' // Vendor image URL from Raw Col R

    // Find and update/replace the row in Library sheet
    const libraryData = librarySheet.getDataRange().getValues()
    let foundRow = -1

    for (let i = 1; i < libraryData.length; i++) {
      // Extract SKU from hyperlink formula if needed
      let cellValue = libraryData[i][0]
      if (typeof cellValue === 'string' && cellValue.startsWith('=HYPERLINK')) {
        // Extract SKU from formula: =HYPERLINK("#'New Cards (Raw)'!C123","SKU123")
        const match = cellValue.match(/"([^"]+)"\)$/)
        if (match) {
          cellValue = match[1]
        }
      }

      if (cellValue === sku || cellValue.toString() === sku.toString()) {
        foundRow = i + 1
        break
      }
    }

    if (foundRow > 0) {
      Logger.log(`Updating existing Library row ${foundRow}`)
      updateLibraryRow(librarySheet, foundRow, result)
    } else {
      Logger.log(`Appending new row to Library`)
      writeToLibrary(librarySheet, result)
    }

    logMessage(result.status, activeRow, sku, `Re-searched: ${result.originalName}`, result.searchURL || '')

    const statusMsg =
      result.status === CONFIG.STATUS.CONFIRMED
        ? '✅ Card found and updated!'
        : result.status === CONFIG.STATUS.AMBIGUOUS
          ? '⚠️ Multiple matches found - check Unconfirmed column'
          : '❌ Card not found - check Unconfirmed column'

    ui.alert('Re-search Complete', statusMsg, ui.ButtonSet.OK)
  } catch (error) {
    ui.alert('Error', 'An error occurred: ' + error.message, ui.ButtonSet.OK)
    Logger.log('Error in researchSingleCard: ' + error.stack)
  }
}

/**
 * Re-search all ambiguous cards (those with flags in Raw sheet)
 */
function researchAmbiguousCards() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()
  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

  if (!rawSheet) {
    ui.alert('Error', `"${sheetPair.rawSheetName}" sheet not found.`, ui.ButtonSet.OK)
    return
  }

  if (!librarySheet) {
    ui.alert(
      'Error',
      `"${sheetPair.librarySheetName}" sheet not found. Please run "Search Scryfall" first.`,
      ui.ButtonSet.OK
    )
    return
  }

  const rawData = rawSheet.getDataRange().getValues()
  const ambiguousRows = []

  // Find all rows in Raw sheet with non-empty Flag column (column A)
  for (let i = 1; i < rawData.length; i++) {
    const flag = rawData[i][CONFIG.RAW_COLS.FLAG]
    if (flag && flag.toString().trim() !== '') {
      const sku = rawData[i][CONFIG.RAW_COLS.SKU]
      ambiguousRows.push({
        rawRow: i + 1,
        sku: sku
      })
    }
  }

  if (ambiguousRows.length === 0) {
    ui.alert(
      'No Ambiguous Cards',
      `No flagged cards found in "${sheetPair.rawSheetName}" sheet. All cards are confirmed!`,
      ui.ButtonSet.OK
    )
    return
  }

  const response = ui.alert(
    'Re-search Ambiguous Cards',
    `Found ${ambiguousRows.length} flagged card(s) in "${sheetPair.rawSheetName}".\n\n` +
      `This will re-search each one using the current parsed data and update "${sheetPair.librarySheetName}".\n\n` +
      'Continue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) {
    return
  }

  try {
    let processedCount = 0
    let confirmedCount = 0
    let stillAmbiguousCount = 0
    let notFoundCount = 0

    Logger.log(`Re-searching ${ambiguousRows.length} flagged cards...`)

    for (const item of ambiguousRows) {
      const rowData = rawData[item.rawRow - 1]
      const result = processCard(rowData, item.rawRow, false, sheetPair.rawSheetName)
      result.imageUrl = rowData[CONFIG.RAW_COLS.HYPERLINK] || '' // Vendor image URL from Raw Col R

      // Find the corresponding Library row by SKU
      const libraryData = librarySheet.getDataRange().getValues()
      let libraryRow = -1

      for (let i = 1; i < libraryData.length; i++) {
        let cellValue = libraryData[i][CONFIG.LIBRARY_COLS.SERIAL]

        // Extract SKU from hyperlink formula if needed
        if (typeof cellValue === 'string' && cellValue.startsWith('=HYPERLINK')) {
          const match = cellValue.match(/"([^"]+)"\)$/)
          if (match) {
            cellValue = match[1]
          }
        }

        if (cellValue === item.sku || cellValue.toString() === item.sku.toString()) {
          libraryRow = i + 1
          break
        }
      }

      // Update or append to Library sheet
      if (libraryRow > 0) {
        Logger.log(`Updating Library row ${libraryRow} for SKU ${item.sku}`)
        updateLibraryRow(librarySheet, libraryRow, result)
      } else {
        Logger.log(`Appending new Library row for SKU ${item.sku}`)
        writeToLibrary(librarySheet, result)
      }

      processedCount++
      switch (result.status) {
        case CONFIG.STATUS.CONFIRMED:
          confirmedCount++
          break
        case CONFIG.STATUS.AMBIGUOUS:
          stillAmbiguousCount++
          break
        case CONFIG.STATUS.NOT_FOUND:
          notFoundCount++
          break
      }

      if (processedCount % 10 === 0) {
        Logger.log(`Re-searched ${processedCount}/${ambiguousRows.length} cards...`)
      }

      Utilities.sleep(CONFIG.API_RATE_LIMIT_MS)
    }

    const summary = `
Re-search Complete!

Total Re-searched: ${processedCount}
Now Confirmed: ${confirmedCount} ✅
Still Ambiguous: ${stillAmbiguousCount} ⚠️
Not Found: ${notFoundCount} ❌
    `

    Logger.log(summary)
    ui.alert('Re-search Complete', summary, ui.ButtonSet.OK)
  } catch (error) {
    ui.alert('Error', 'An error occurred: ' + error.message, ui.ButtonSet.OK)
    Logger.log('Error in researchAmbiguousCards: ' + error.stack)
  }
}

/**
 * Re-search all flagged/ambiguous cards WITH promo cards included
 * Useful for promo-only sets like Judge Gift Cards (J14, J15), Ultimate Masters Box Toppers (PUMA), etc.
 */
function researchAmbiguousCardsIncludePromos() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()
  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

  if (!rawSheet) {
    ui.alert('Error', `"${sheetPair.rawSheetName}" sheet not found.`, ui.ButtonSet.OK)
    return
  }

  if (!librarySheet) {
    ui.alert(
      'Error',
      `"${sheetPair.librarySheetName}" sheet not found. Please run "Search Scryfall" first.`,
      ui.ButtonSet.OK
    )
    return
  }

  const rawData = rawSheet.getDataRange().getValues()
  const ambiguousRows = []

  // Find all rows in Raw sheet with non-empty Flag column (column A)
  for (let i = 1; i < rawData.length; i++) {
    const flag = rawData[i][CONFIG.RAW_COLS.FLAG]
    if (flag && flag.toString().trim() !== '') {
      const sku = rawData[i][CONFIG.RAW_COLS.SKU]
      ambiguousRows.push({
        rawRow: i + 1,
        sku: sku
      })
    }
  }

  if (ambiguousRows.length === 0) {
    ui.alert(
      'No Ambiguous Cards',
      `No flagged cards found in "${sheetPair.rawSheetName}" sheet. All cards are confirmed!`,
      ui.ButtonSet.OK
    )
    return
  }

  const response = ui.alert(
    'Re-search Ambiguous Cards (Include Promos)',
    `Found ${ambiguousRows.length} flagged card(s) in "${sheetPair.rawSheetName}".\n\n` +
      '⚠️ This will search WITH promo cards included (useful for Judge Gift Cards, Ultimate Box Toppers, etc.).\n\n' +
      `This will re-search each one using the current parsed data and update "${sheetPair.librarySheetName}".\n\n` +
      'Continue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) {
    return
  }

  try {
    let processedCount = 0
    let confirmedCount = 0
    let stillAmbiguousCount = 0
    let notFoundCount = 0

    Logger.log(`Re-searching ${ambiguousRows.length} flagged cards (INCLUDE PROMOS)...`)

    for (const item of ambiguousRows) {
      const rowData = rawData[item.rawRow - 1]
      const result = processCard(rowData, item.rawRow, true, sheetPair.rawSheetName) // Pass includePromos=true and rawSheetName
      result.imageUrl = rowData[CONFIG.RAW_COLS.HYPERLINK] || '' // Vendor image URL from Raw Col R

      // Find the corresponding Library row by SKU
      const libraryData = librarySheet.getDataRange().getValues()
      let libraryRow = -1

      for (let i = 1; i < libraryData.length; i++) {
        let cellValue = libraryData[i][CONFIG.LIBRARY_COLS.SERIAL]

        // Extract SKU from hyperlink formula if needed
        if (typeof cellValue === 'string' && cellValue.startsWith('=HYPERLINK')) {
          const match = cellValue.match(/"([^"]+)"\)$/)
          if (match) {
            cellValue = match[1]
          }
        }

        if (cellValue === item.sku || cellValue.toString() === item.sku.toString()) {
          libraryRow = i + 1
          break
        }
      }

      // Update or append to Library sheet
      if (libraryRow > 0) {
        Logger.log(`Updating Library row ${libraryRow} for SKU ${item.sku}`)
        updateLibraryRow(librarySheet, libraryRow, result)
      } else {
        Logger.log(`Appending new Library row for SKU ${item.sku}`)
        writeToLibrary(librarySheet, result)
      }

      processedCount++
      switch (result.status) {
        case CONFIG.STATUS.CONFIRMED:
          confirmedCount++
          break
        case CONFIG.STATUS.AMBIGUOUS:
          stillAmbiguousCount++
          break
        case CONFIG.STATUS.NOT_FOUND:
          notFoundCount++
          break
      }

      if (processedCount % 10 === 0) {
        Logger.log(`Re-searched ${processedCount}/${ambiguousRows.length} cards...`)
      }

      Utilities.sleep(CONFIG.API_RATE_LIMIT_MS)
    }

    const summary = `
Re-search Complete (Promos Included)!

Total Re-searched: ${processedCount}
Now Confirmed: ${confirmedCount} ✅
Still Ambiguous: ${stillAmbiguousCount} ⚠️
Not Found: ${notFoundCount} ❌
    `

    Logger.log(summary)
    ui.alert('Re-search Complete', summary, ui.ButtonSet.OK)
  } catch (error) {
    ui.alert('Error', 'An error occurred: ' + error.message, ui.ButtonSet.OK)
    Logger.log('Error in researchAmbiguousCardsIncludePromos: ' + error.stack)
  }
}

// ============================================================================
// PROCESSING CORE
// ============================================================================

/**
 * Process cards in batches with automatic resume capability
 * @param {string} rawSheetName - Name of the Raw sheet to process
 * @param {string} librarySheetName - Name of the Library sheet to output to
 */
function processCardsBatched(rawSheetName, librarySheetName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const rawSheet = ss.getSheetByName(rawSheetName)
  const librarySheet = ss.getSheetByName(librarySheetName)
  const props = PropertiesService.getScriptProperties()

  const rawData = rawSheet.getDataRange().getValues()
  const dataRows = rawData.slice(1) // Skip header
  const totalCards = dataRows.length

  let startIndex = parseInt(props.getProperty('LAST_PROCESSED_INDEX') || '0')
  const endIndex = Math.min(startIndex + CONFIG.BATCH_SIZE, totalCards)

  Logger.log(
    `Processing batch from "${rawSheetName}": rows ${startIndex + 2} to ${endIndex + 1} (of ${totalCards + 1} total)`
  )

  let processedCount = 0
  let confirmedCount = 0
  let ambiguousCount = 0
  let notFoundCount = 0
  let errorCount = 0

  const libraryRows = []

  for (let i = startIndex; i < endIndex; i++) {
    const rowData = dataRows[i]
    const rowNumber = i + 2 // +2 for header and 0-indexing

    try {
      const result = processCard(rowData, rowNumber, false, rawSheetName)
      libraryRows.push(createLibraryRow(result))

      processedCount++
      switch (result.status) {
        case CONFIG.STATUS.CONFIRMED:
          confirmedCount++
          break
        case CONFIG.STATUS.AMBIGUOUS:
          ambiguousCount++
          break
        case CONFIG.STATUS.NOT_FOUND:
          notFoundCount++
          break
        case CONFIG.STATUS.ERROR:
          errorCount++
          break
      }

      if (processedCount % CONFIG.CHECKPOINT_INTERVAL === 0) {
        Logger.log(`Processed ${startIndex + processedCount}/${totalCards} cards...`)
      }

      Utilities.sleep(CONFIG.API_RATE_LIMIT_MS)
    } catch (error) {
      errorCount++
      logError(rowNumber, rowData, error)
      Logger.log(`Error processing row ${rowNumber}: ${error.message}`)
      libraryRows.push(createEmptyLibraryRow())
    }
  }

  // Write this batch to Library sheet
  if (libraryRows.length > 0) {
    Logger.log(`Writing ${libraryRows.length} rows to Library sheet...`)
    const targetRow = startIndex + 2 // +2 for header row
    librarySheet.getRange(targetRow, 1, libraryRows.length, 22).setValues(libraryRows)

    // Write Ron Print (Col X) separately — targeted write to avoid alignment issues
    const ronPrintCol = CONFIG.LIBRARY_COLS.RON_PRINT + 1 // 1-indexed = 24
    const ronPrintValues = dataRows.slice(startIndex, endIndex).map(row =>
      [row[CONFIG.RAW_COLS.HYPERLINK] || '']
    )
    librarySheet.getRange(targetRow, ronPrintCol, ronPrintValues.length, 1).setValues(ronPrintValues)
    Logger.log(`Wrote ${ronPrintValues.length} Ron Print values to column ${ronPrintCol}`)
  }

  const newIndex = endIndex
  const isComplete = newIndex >= totalCards

  if (isComplete) {
    props.deleteProperty('LAST_PROCESSED_INDEX')

    const summary = `
✅ Processing Complete!
Total: ${totalCards}
Confirmed: ${confirmedCount}
Ambiguous: ${ambiguousCount}
Not Found: ${notFoundCount}
Errors: ${errorCount}
    `
    Logger.log(summary)
    logMessage('COMPLETE', 0, '', summary)

    SpreadsheetApp.getUi().alert('Processing Complete', summary, SpreadsheetApp.getUi().ButtonSet.OK)
  } else {
    props.setProperty('LAST_PROCESSED_INDEX', newIndex.toString())

    const progress = `
📊 Batch Complete
Processed: ${newIndex}/${totalCards} (${Math.round((newIndex / totalCards) * 100)}%)
This batch: ${processedCount} cards
Confirmed: ${confirmedCount} | Ambiguous: ${ambiguousCount}
Not Found: ${notFoundCount} | Errors: ${errorCount}

⏭️ Click "Search Scryfall" again to continue...
    `
    Logger.log(progress)
    logMessage('BATCH_COMPLETE', newIndex, '', progress)

    SpreadsheetApp.getUi().alert('Batch Complete - More Cards Remaining', progress, SpreadsheetApp.getUi().ButtonSet.OK)
  }
}

/**
 * Process a single card row
 */
/**
 * Process a single card row
 * @param {Array} rowData - Raw row data
 * @param {number} rowNumber - Row number in sheet
 * @param {boolean} includePromos - If true, includes promo cards in search (default: false)
 * @param {string} rawSheetName - Name of the Raw sheet being processed (optional, will detect if not provided)
 * @returns {Object} Processing result
 */
function processCard(rowData, rowNumber, includePromos = false, rawSheetName = null) {
  const sku = rowData[CONFIG.RAW_COLS.SKU]
  const cardNameRaw = rowData[CONFIG.RAW_COLS.CARD_NAME]
  const setCode = rowData[CONFIG.RAW_COLS.SET]
  const cardType = rowData[CONFIG.RAW_COLS.CARD_TYPE]

  Logger.log(`Processing Row ${rowNumber}: ${cardNameRaw} [${setCode}]${includePromos ? ' (include promos)' : ''}`)

  // Use parsed data from Raw sheet
  const parsed = {
    cleanName: rowData[CONFIG.RAW_COLS.CLEAN_NAME] || cardNameRaw,
    collectorNumber: rowData[CONFIG.RAW_COLS.COLLECTOR_NUM] || '',
    language: rowData[CONFIG.RAW_COLS.LANGUAGE] || 'en',
    isExtendedArt: rowData[CONFIG.RAW_COLS.EXTENDED_ART] === 'TRUE' || rowData[CONFIG.RAW_COLS.EXTENDED_ART] === true,
    isBorderless: rowData[CONFIG.RAW_COLS.BORDERLESS] === 'TRUE' || rowData[CONFIG.RAW_COLS.BORDERLESS] === true,
    isFullArt: rowData[CONFIG.RAW_COLS.FULL_ART] === 'TRUE' || rowData[CONFIG.RAW_COLS.FULL_ART] === true,
    isShowcase: rowData[CONFIG.RAW_COLS.SHOWCASE] === 'TRUE' || rowData[CONFIG.RAW_COLS.SHOWCASE] === true,
    isRetro: rowData[CONFIG.RAW_COLS.RETRO] === 'TRUE' || rowData[CONFIG.RAW_COLS.RETRO] === true,
    isEtched: rowData[CONFIG.RAW_COLS.ETCHED] === 'TRUE' || rowData[CONFIG.RAW_COLS.ETCHED] === true,
    flavorName: rowData[CONFIG.RAW_COLS.FLAVOR_NAME] || ''
  }

  Logger.log(`Using parsed data: ${parsed.cleanName}`)

  // Build Scryfall search query (uses ScryfallAPI.gs)
  const searchResult = searchScryfall(parsed, setCode, includePromos)

  // Create result object
  const result = {
    rowNumber: rowNumber,
    sku: sku,
    originalName: cardNameRaw,
    parsed: parsed,
    setCode: setCode,
    cardType: cardType,
    status: searchResult.status,
    card: searchResult.card,
    searchURL: searchResult.searchURL,
    libraryData: null
  }

  // If we found exactly one card, extract all data
  if (searchResult.status === CONFIG.STATUS.CONFIRMED && searchResult.card) {
    result.libraryData = extractCardData(searchResult.card, parsed, sku, cardType)
  }

  // Check for name mismatch between parsed clean name and Scryfall result
  const nameMismatch = result.status === CONFIG.STATUS.CONFIRMED &&
    result.libraryData &&
    !checkNameContains(parsed.cleanName, result.libraryData.cardName)

  // Update flag and search URL in Raw sheet for non-confirmed cards
  // Detect which raw sheet to update if not provided
  if (!rawSheetName) {
    const sheetPair = getActiveSheetPair()
    rawSheetName = sheetPair.rawSheetName
  }

  const rawSheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(rawSheetName)
  if (rawSheet && result.status !== CONFIG.STATUS.CONFIRMED) {
    rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.FLAG + 1).setValue('⚠️')
    // Write search URL to column Q for AMBIGUOUS or NOT_FOUND cards
    if (result.status === CONFIG.STATUS.AMBIGUOUS || result.status === CONFIG.STATUS.NOT_FOUND) {
      rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.SEARCH_URL + 1).setValue(result.searchURL || '')
    }
  } else if (rawSheet && result.status === CONFIG.STATUS.CONFIRMED) {
    if (nameMismatch) {
      // Card was found on Scryfall but the name doesn't match the parsed clean name
      rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.FLAG + 1).setValue('⚠️')
      rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.SEARCH_URL + 1).setValue(
        `NAME MISMATCH: Raw='${parsed.cleanName}' vs Scryfall='${result.libraryData.cardName}'`
      )
      Logger.log(`Name mismatch at row ${rowNumber}: Raw='${parsed.cleanName}' vs Scryfall='${result.libraryData.cardName}'`)
    } else {
      rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.FLAG + 1).setValue('') // Clear flag for confirmed cards
      rawSheet.getRange(rowNumber, CONFIG.RAW_COLS.SEARCH_URL + 1).setValue('') // Clear search URL for confirmed cards
    }
  }

  return result
}

/**
 * Create a library row array from result data
 */
function createLibraryRow(result) {
  const serialHyperlink = result.rowNumber
    ? `=HYPERLINK("#'New Cards (Raw)'!C${result.rowNumber}","${result.sku}")`
    : result.sku

  return [
    serialHyperlink, // Serial (with hyperlink to Raw sheet)
    '', // Naming (formula - leave empty for now)
    result.libraryData?.cardName || '',
    result.libraryData?.setName || '',
    result.libraryData?.retro || false,
    result.libraryData?.extendedArt || false,
    result.libraryData?.showcase || false,
    result.libraryData?.borderless || false,
    result.libraryData?.etched || false,
    result.libraryData?.foil || '',
    result.libraryData?.language || result.parsed?.language || 'en',
    result.libraryData?.flavorName || '',
    result.libraryData?.link || '',
    result.cardType || '', // Card Type (from Raw sheet column E)
    result.libraryData?.set || result.setCode,
    result.libraryData?.collectorNumber || result.parsed?.collectorNumber || '',
    result.libraryData?.colors || '',
    result.libraryData?.colorIdentity || '',
    result.libraryData?.typeLine || '',
    result.libraryData?.manaCost || '',
    result.libraryData?.scryfallId || '',
    '' // Coding (formula - leave empty for now)
  ]
}

/**
 * Create an empty library row (for error cases)
 */
function createEmptyLibraryRow() {
  return Array(22).fill('')
}

/**
 * Update a specific row in the Library sheet with new result data
 */
function updateLibraryRow(sheet, rowNumber, result) {
  const row = createLibraryRow(result)
  sheet.getRange(rowNumber, 1, 1, row.length).setValues([row])
  // Write Ron Print separately (targeted — doesn't depend on row array alignment)
  if (result.imageUrl) {
    sheet.getRange(rowNumber, CONFIG.LIBRARY_COLS.RON_PRINT + 1).setValue(result.imageUrl)
  }
  Logger.log(`Updated Library row ${rowNumber}`)
}

/**
 * Write result to Library sheet (for single re-search operations)
 */
function writeToLibrary(sheet, result) {
  const row = createLibraryRow(result)
  sheet.appendRow(row)
  // Write Ron Print to the newly appended row
  if (result.imageUrl) {
    const newRow = sheet.getLastRow()
    sheet.getRange(newRow, CONFIG.LIBRARY_COLS.RON_PRINT + 1).setValue(result.imageUrl)
  }
}

// ============================================================================
// NAME MISMATCH CHECK (STANDALONE)
// ============================================================================

/**
 * Check all cards for name mismatches between Raw sheet Clean Name (Col F)
 * and Library sheet Card Name (Col C). Flags mismatches with ⚠️ in Raw Col A
 * and writes mismatch details to Raw Col Q.
 *
 * This does NOT clear existing ⚠️ flags from ambiguous/not-found cards.
 * It only adds flags for name mismatches.
 */
function checkNameMismatches() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()

  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

  if (!rawSheet) {
    ui.alert('Error', `"${sheetPair.rawSheetName}" sheet not found.`, ui.ButtonSet.OK)
    return
  }

  if (!librarySheet) {
    ui.alert(
      'Error',
      `"${sheetPair.librarySheetName}" sheet not found. Please run "Search Scryfall" first.`,
      ui.ButtonSet.OK
    )
    return
  }

  const response = ui.alert(
    'Check Name Mismatches',
    `This will compare Clean Name (Col F) in "${sheetPair.rawSheetName}" against ` +
      `Card Name (Col C) in "${sheetPair.librarySheetName}".\n\n` +
      'Mismatches will be flagged with ⚠️ in Column A.\n' +
      'Existing flags from ambiguous/not-found cards will NOT be cleared.\n\n' +
      'Continue?',
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) return

  try {
    const rawData = rawSheet.getDataRange().getValues()
    const libraryData = librarySheet.getDataRange().getValues()

    // Build Library SKU → Card Name lookup map
    // Library Col A (index 0) = Serial (may be HYPERLINK formula), Col C (index 2) = Card Name
    const libraryMap = new Map()
    for (let i = 1; i < libraryData.length; i++) {
      let sku = libraryData[i][CONFIG.LIBRARY_COLS.SERIAL]

      // Extract SKU from hyperlink formula if needed
      if (typeof sku === 'string' && sku.startsWith('=HYPERLINK')) {
        const match = sku.match(/"([^"]+)"\)$/)
        if (match) {
          sku = match[1]
        }
      }

      const cardName = libraryData[i][CONFIG.LIBRARY_COLS.CARD_NAME]
      if (sku && cardName) {
        libraryMap.set(sku.toString(), cardName.toString())
      }
    }

    let matchedCount = 0
    let mismatchCount = 0
    let clearedCount = 0
    const flagUpdates = [] // [{row, flag, message}]

    for (let i = 1; i < rawData.length; i++) {
      const rawRow = i + 1 // 1-indexed sheet row
      const sku = rawData[i][CONFIG.RAW_COLS.SKU]
      const cleanName = rawData[i][CONFIG.RAW_COLS.CLEAN_NAME]

      if (!sku || !cleanName) continue

      const scryfallName = libraryMap.get(sku.toString())
      if (!scryfallName) continue // No matching Library entry

      matchedCount++

      const existingQ = (rawData[i][CONFIG.RAW_COLS.SEARCH_URL] || '').toString()
      const hadMismatchFlag = existingQ.startsWith('NAME MISMATCH:')

      if (!checkNameContains(cleanName, scryfallName)) {
        mismatchCount++
        flagUpdates.push({
          row: rawRow,
          flag: '⚠️',
          message: `NAME MISMATCH: Raw='${cleanName}' vs Scryfall='${scryfallName}'`
        })
      } else if (hadMismatchFlag) {
        // Previously flagged as mismatch but now matches — clear it
        clearedCount++
        flagUpdates.push({
          row: rawRow,
          flag: '',
          message: ''
        })
      }
    }

    // Apply flag updates
    for (const update of flagUpdates) {
      rawSheet.getRange(update.row, CONFIG.RAW_COLS.FLAG + 1).setValue(update.flag)
      rawSheet.getRange(update.row, CONFIG.RAW_COLS.SEARCH_URL + 1).setValue(update.message)
    }

    const summary =
      `Name Mismatch Check Complete\n\n` +
      `Matched Cards: ${matchedCount}\n` +
      `Name Mismatches Found: ${mismatchCount}\n` +
      (clearedCount > 0 ? `Previously Flagged Now Resolved: ${clearedCount}\n` : '') +
      `\n` +
      (mismatchCount > 0
        ? `⚠️ ${mismatchCount} card(s) flagged. Check Column A for ⚠️ and Column Q for details.`
        : '✅ All card names match!')

    Logger.log(summary)
    ui.alert('Name Mismatch Check', summary, ui.ButtonSet.OK)
  } catch (error) {
    ui.alert('Error', `An error occurred: ${error.message}`, ui.ButtonSet.OK)
    Logger.log(`Error in checkNameMismatches: ${error.stack}`)
  }
}

// ============================================================================
// SHEET MANAGEMENT
// ============================================================================

/**
 * Initialize or validate required sheets
 * @param {string} rawSheetName - Name of the Raw sheet
 * @param {string} librarySheetName - Name of the Library sheet
 */
function initializeSheets(rawSheetName, librarySheetName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet()

  let rawSheet = ss.getSheetByName(rawSheetName)
  if (!rawSheet) {
    throw new Error(`"${rawSheetName}" sheet not found.`)
  }

  let librarySheet = ss.getSheetByName(librarySheetName)
  if (!librarySheet) {
    librarySheet = ss.insertSheet(librarySheetName)
    setupLibraryHeaders(librarySheet)
  }

  let logSheet = ss.getSheetByName(CONFIG.SHEET_LOG)
  if (!logSheet) {
    logSheet = ss.insertSheet(CONFIG.SHEET_LOG)
    setupLogHeaders(logSheet)
  }

  Logger.log(`Sheets initialized successfully: "${rawSheetName}" -> "${librarySheetName}"`)
}

/**
 * Set up Library sheet headers
 */
function setupLibraryHeaders(sheet) {
  const headers = [
    'Serial',
    'Naming',
    'Card Name',
    'Set Name',
    'Retro?',
    'Extended Art?',
    'Showcase?',
    'Borderless?',
    'Etched?',
    'Foil?',
    'Language',
    'Flavor Name',
    'Link',
    'Card Type',
    'Set',
    'Collector #',
    'Color',
    'Color Identity',
    'Type Line',
    'Mana Cost',
    'Scryfall ID',
    'Coding'
  ]

  sheet.getRange(1, 1, 1, headers.length).setValues([headers])
  sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold')
  sheet.setFrozenRows(1)

  Logger.log('Library headers set up')
}

/**
 * Set up Log sheet headers
 */
function setupLogHeaders(sheet) {
  const headers = ['Timestamp', 'Row #', 'SKU', 'Original Name', 'Status', 'Message', 'Search URL']

  sheet.getRange(1, 1, 1, headers.length).setValues([headers])
  sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold')
  sheet.setFrozenRows(1)

  Logger.log('Log headers set up')
}

/**
 * Clear Library sheet (keep headers)
 * Detects which Library sheet to clear based on active sheet
 */
function clearLibrarySheet() {
  const ui = SpreadsheetApp.getUi()
  const sheetPair = getActiveSheetPair()

  const response = ui.alert(
    'Clear Library Sheet',
    `This will delete all data in the "${sheetPair.librarySheetName}" sheet (headers will remain) and reset processing progress.\n\nContinue?`,
    ui.ButtonSet.YES_NO
  )

  if (response !== ui.Button.YES) {
    return
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)
  const props = PropertiesService.getScriptProperties()

  if (librarySheet) {
    const lastRow = librarySheet.getLastRow()
    if (lastRow > 1) {
      librarySheet.deleteRows(2, lastRow - 1)
    }

    props.deleteProperty('LAST_PROCESSED_INDEX')

    ui.alert('Success', `"${sheetPair.librarySheetName}" sheet cleared and progress reset.`, ui.ButtonSet.OK)
  } else {
    ui.alert('Error', `"${sheetPair.librarySheetName}" sheet not found.`, ui.ButtonSet.OK)
  }
}

// ============================================================================
// PROGRESS AND STATUS
// ============================================================================

/**
 * Show processing progress
 */
function showProgress() {
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)
  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const props = PropertiesService.getScriptProperties()

  if (!rawSheet || !librarySheet) {
    const ui = SpreadsheetApp.getUi()
    ui.alert('Error', 'Could not find the required sheets.', ui.ButtonSet.OK)
    return
  }

  const totalCards = rawSheet.getLastRow() - 1
  const processedCards = librarySheet.getLastRow() - 1
  const lastIndex = props.getProperty('LAST_PROCESSED_INDEX')

  let message = `
📊 Processing Progress:
━━━━━━━━━━━━━━━━━━━━━━━━━━
Raw Sheet: ${sheetPair.rawSheetName}
Library Sheet: ${sheetPair.librarySheetName}

Total Cards: ${totalCards}
Processed: ${processedCards}
Remaining: ${totalCards - processedCards}
Progress: ${Math.round((processedCards / totalCards) * 100)}%
  `

  if (lastIndex) {
    const pausedAt = parseInt(lastIndex) + 2
    message += `\n⏸️ Paused at row: ${pausedAt}\n`
    message += `\n💡 Click "Search Scryfall" to resume`
  } else if (processedCards >= totalCards) {
    message += `\n✅ Processing Complete!`
  } else if (processedCards > 0) {
    message += `\n⚠️ Incomplete processing detected`
    message += `\n💡 Click "Search Scryfall" to continue`
  }

  const ui = SpreadsheetApp.getUi()
  ui.alert('Processing Progress', message, ui.ButtonSet.OK)
}

function pauseProcessing() {
  const props = PropertiesService.getScriptProperties()
  const lastIndex = props.getProperty('LAST_PROCESSED_INDEX')

  if (!lastIndex) {
    SpreadsheetApp.getUi().alert(
      'No Active Processing',
      'There is no processing currently in progress or paused.',
      SpreadsheetApp.getUi().ButtonSet.OK
    )
    return
  }

  const ui = SpreadsheetApp.getUi()
  ui.alert(
    'Processing Paused',
    `Processing is currently paused at row ${parseInt(lastIndex) + 2}.\n\n` +
      'To resume, click "Search Scryfall" from the menu.\n' +
      'To start over, use "Clear Library Sheet" first.',
    ui.ButtonSet.OK
  )
}

function resumeProcessing() {
  startProcessing()
}

function showSettings() {
  SpreadsheetApp.getUi().alert(
    'Feature Coming Soon',
    'Settings panel will be added in next version.',
    SpreadsheetApp.getUi().ButtonSet.OK
  )
}

// ============================================================================
// LOGGING
// ============================================================================

/**
 * Log an error to the log sheet
 */
function logError(rowNumber, rowData, error) {
  logMessage(CONFIG.STATUS.ERROR, rowNumber, rowData[CONFIG.RAW_COLS.SKU], error.message)
}

/**
 * Log a message to the log sheet
 */
function logMessage(status, rowNumber, sku, message, searchURL = '') {
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const logSheet = ss.getSheetByName(CONFIG.SHEET_LOG)

  if (logSheet) {
    const row = [new Date(), rowNumber, sku, '', status, message, searchURL]
    logSheet.appendRow(row)
  }
}
