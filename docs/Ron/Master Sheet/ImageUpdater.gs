/**
 * ImageUpdater.gs - Reprint Image Update Workflow
 *
 * Updates Ron Print (vendor image URL) for existing Library entries
 * when the vendor reprints a card with a new/updated photo.
 *
 * Workflow:
 * 1. User pastes reprinted card entries into Raw sheet (with new image links)
 * 2. User runs "Parse Card Names" + "Extract Hyperlinks" (existing steps)
 * 3. User runs "🖼️ Update Reprint Images" (this module)
 * 4. Script matches parsed Raw rows against Library by SET|COLLECTOR#|LANG|CARD_TYPE
 * 5. Shows preview of changes, user confirms
 * 6. Updates Ron Print column in Library, marks Raw rows as IMAGE_UPDATED
 *
 * Dependencies: Code.gs (CONFIG, getActiveSheetPair, logMessage),
 *               GooglePhotosUrl.gs (convertHyperlinkToDirectUrl)
 */

// ============================================================================
// MAIN WORKFLOW
// ============================================================================

/**
 * Scans parsed Raw rows with hyperlinks and updates matching Library entries
 * with new Ron Print image URLs. Designed for vendor reprints.
 */
function updateReprintImages() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()

  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

  if (!rawSheet || !librarySheet) {
    ui.alert(
      'Error',
      `Could not find sheets: "${sheetPair.rawSheetName}" / "${sheetPair.librarySheetName}"`,
      ui.ButtonSet.OK
    )
    return
  }

  // 1. Find candidates: parsed Raw rows with hyperlinks
  const rawData = rawSheet.getDataRange().getValues()
  const candidates = []

  for (let i = 1; i < rawData.length; i++) {
    const imageUrl = rawData[i][CONFIG.RAW_COLS.HYPERLINK]
    const status = rawData[i][CONFIG.RAW_COLS.STATUS]
    if (imageUrl && status === 'PARSED') {
      candidates.push({
        rawRow: i + 1,
        sku: rawData[i][CONFIG.RAW_COLS.SKU],
        setCode: (rawData[i][CONFIG.RAW_COLS.SET] || '').toString().toUpperCase(),
        collectorNum: (rawData[i][CONFIG.RAW_COLS.COLLECTOR_NUM] || '').toString(),
        language: (rawData[i][CONFIG.RAW_COLS.LANGUAGE] || 'en').toString().toLowerCase(),
        cardType: (rawData[i][CONFIG.RAW_COLS.CARD_TYPE] || '').toString(),
        imageUrl: imageUrl.toString(),
        cleanName: rawData[i][CONFIG.RAW_COLS.CLEAN_NAME] || rawData[i][CONFIG.RAW_COLS.CARD_NAME]
      })
    }
  }

  if (candidates.length === 0) {
    ui.alert(
      'No Candidates',
      'No parsed rows with hyperlinks found in the Raw sheet.\n\n' +
        'Make sure you\'ve run "Parse Card Names" and "Extract Hyperlinks" first.',
      ui.ButtonSet.OK
    )
    return
  }

  // 2. Build Library index: SET|COLLECTOR#|LANG|CARD_TYPE → {row, currentImage, cardName}
  const libData = librarySheet.getDataRange().getValues()
  const libIndex = new Map()

  for (let i = 1; i < libData.length; i++) {
    const key = buildMatchKey(
      libData[i][CONFIG.LIBRARY_COLS.SET],
      libData[i][CONFIG.LIBRARY_COLS.COLLECTOR_NUM],
      libData[i][CONFIG.LIBRARY_COLS.LANGUAGE],
      libData[i][CONFIG.LIBRARY_COLS.CARD_TYPE]
    )
    libIndex.set(key, {
      row: i + 1,
      currentImage: (libData[i][CONFIG.LIBRARY_COLS.RON_PRINT] || '').toString(),
      cardName: libData[i][CONFIG.LIBRARY_COLS.CARD_NAME]
    })
  }

  // 3. Match candidates against Library
  const updates = []
  const newCards = []
  const unchanged = []

  for (const c of candidates) {
    const key = buildMatchKey(c.setCode, c.collectorNum, c.language, c.cardType)
    const match = libIndex.get(key)

    if (!match) {
      newCards.push(c)
    } else if (c.imageUrl !== match.currentImage) {
      updates.push({
        rawRow: c.rawRow,
        sku: c.sku,
        setCode: c.setCode,
        collectorNum: c.collectorNum,
        language: c.language,
        cardType: c.cardType,
        imageUrl: c.imageUrl,
        cleanName: c.cleanName,
        libraryRow: match.row,
        oldImage: match.currentImage,
        libraryName: match.cardName
      })
    } else {
      unchanged.push(c)
    }
  }

  // 4. Preview and confirm
  if (updates.length === 0) {
    ui.alert(
      'No Updates Needed',
      `Checked ${candidates.length} card(s):\n\n` +
        `• ${unchanged.length} already have the current image\n` +
        `• ${newCards.length} are new (not in Library — use "Search Scryfall" for those)\n\n` +
        'No image changes to apply.',
      ui.ButtonSet.OK
    )
    return
  }

  const previewLines = updates
    .slice(0, 15)
    .map(u => {
      const oldSnippet = u.oldImage ? '(has existing)' : '(empty)'
      return `• ${u.libraryName} [${u.setCode} #${u.collectorNum}] — Row ${u.libraryRow} ${oldSnippet}`
    })
    .join('\n')

  const confirm = ui.alert(
    'Update Reprint Images',
    `Found ${updates.length} card(s) with new/changed images:\n\n` +
      previewLines +
      (updates.length > 15 ? `\n... and ${updates.length - 15} more` : '') +
      `\n\n${newCards.length} new card(s) skipped (use Search Scryfall).\n` +
      `${unchanged.length} card(s) already current.\n\n` +
      'Update Ron Print column for these cards?',
    ui.ButtonSet.YES_NO
  )

  if (confirm !== ui.Button.YES) return

  // 5. Apply updates — targeted write to Ron Print column only
  const ronPrintCol = CONFIG.LIBRARY_COLS.RON_PRINT + 1 // 1-indexed
  let updatedCount = 0
  let errorCount = 0

  for (const u of updates) {
    try {
      librarySheet.getRange(u.libraryRow, ronPrintCol).setValue(u.imageUrl)

      // Mark Raw row status
      rawSheet.getRange(u.rawRow, CONFIG.RAW_COLS.STATUS + 1).setValue('IMAGE_UPDATED')

      // Log the change
      logMessage(
        'IMAGE_UPDATED',
        u.rawRow,
        u.sku,
        `Reprint image updated: ${u.libraryName} [${u.setCode} #${u.collectorNum}]`,
        u.oldImage ? `Previous: ${u.oldImage.substring(0, 60)}...` : 'No previous image'
      )

      updatedCount++
    } catch (error) {
      errorCount++
      Logger.log(`Error updating row ${u.libraryRow}: ${error.message}`)
    }
  }

  ui.alert(
    'Update Complete',
    `✅ Updated ${updatedCount} image(s) in "${sheetPair.librarySheetName}".\n` +
      (errorCount > 0 ? `⚠️ ${errorCount} error(s) — check Processing Log.\n` : '') +
      `${newCards.length} new card(s) skipped.\n\n` +
      'Raw rows marked as IMAGE_UPDATED.',
    ui.ButtonSet.OK
  )
}

// ============================================================================
// PREVIEW (READ-ONLY)
// ============================================================================

/**
 * Preview what image changes would be applied, without writing anything.
 */
function previewReprintImageChanges() {
  const ui = SpreadsheetApp.getUi()
  const ss = SpreadsheetApp.getActiveSpreadsheet()
  const sheetPair = getActiveSheetPair()

  const rawSheet = ss.getSheetByName(sheetPair.rawSheetName)
  const librarySheet = ss.getSheetByName(sheetPair.librarySheetName)

  if (!rawSheet || !librarySheet) {
    ui.alert('Error', 'Required sheets not found.', ui.ButtonSet.OK)
    return
  }

  const rawData = rawSheet.getDataRange().getValues()
  const libData = librarySheet.getDataRange().getValues()

  // Build Library index
  const libIndex = new Map()
  for (let i = 1; i < libData.length; i++) {
    const key = buildMatchKey(
      libData[i][CONFIG.LIBRARY_COLS.SET],
      libData[i][CONFIG.LIBRARY_COLS.COLLECTOR_NUM],
      libData[i][CONFIG.LIBRARY_COLS.LANGUAGE],
      libData[i][CONFIG.LIBRARY_COLS.CARD_TYPE]
    )
    libIndex.set(key, {
      row: i + 1,
      currentImage: (libData[i][CONFIG.LIBRARY_COLS.RON_PRINT] || '').toString(),
      cardName: libData[i][CONFIG.LIBRARY_COLS.CARD_NAME]
    })
  }

  // Scan candidates
  let wouldUpdate = 0
  let newCards = 0
  let alreadyCurrent = 0
  const details = []

  for (let i = 1; i < rawData.length; i++) {
    const imageUrl = rawData[i][CONFIG.RAW_COLS.HYPERLINK]
    const status = rawData[i][CONFIG.RAW_COLS.STATUS]
    if (!imageUrl || status !== 'PARSED') continue

    const key = buildMatchKey(
      rawData[i][CONFIG.RAW_COLS.SET],
      rawData[i][CONFIG.RAW_COLS.COLLECTOR_NUM],
      rawData[i][CONFIG.RAW_COLS.LANGUAGE],
      rawData[i][CONFIG.RAW_COLS.CARD_TYPE]
    )
    const match = libIndex.get(key)

    if (!match) {
      newCards++
    } else if (imageUrl.toString() !== match.currentImage) {
      wouldUpdate++
      if (details.length < 20) {
        details.push(
          `Row ${i + 1}: ${match.cardName} [${rawData[i][CONFIG.RAW_COLS.SET]}] — ` +
            (match.currentImage ? 'image differs' : 'no current image')
        )
      }
    } else {
      alreadyCurrent++
    }
  }

  const report = [
    `📊 Reprint Image Preview for "${sheetPair.librarySheetName}"`,
    '',
    `🖼️ Would update: ${wouldUpdate}`,
    `✅ Already current: ${alreadyCurrent}`,
    `🆕 New cards (not in Library): ${newCards}`,
    '',
    wouldUpdate > 0 ? 'Changes:' : '',
    ...details,
    details.length < wouldUpdate ? `... and ${wouldUpdate - details.length} more` : ''
  ]
    .filter(Boolean)
    .join('\n')

  ui.alert('Preview — No Changes Made', report, ui.ButtonSet.OK)
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Build composite match key from card identifiers.
 * Key format: "SET|COLLECTOR#|LANG|CARD_TYPE" (normalized)
 *
 * @param {string} setCode - Set code (e.g., "IMA", "MM3")
 * @param {string|number} collectorNum - Collector number
 * @param {string} language - Language code (e.g., "en", "ja")
 * @param {string} cardType - Card type / finish (Normal, Holo, Foil)
 * @returns {string} Normalized composite key
 */
function buildMatchKey(setCode, collectorNum, language, cardType) {
  return [
    (setCode || '').toString().toUpperCase(),
    (collectorNum || '').toString(),
    (language || 'en').toString().toLowerCase(),
    normalizeCardType(cardType)
  ].join('|')
}

/**
 * Normalize card type for matching.
 * Uppercases the type for consistent comparison.
 *
 * @param {string} cardType - Raw card type string
 * @returns {string} Normalized card type
 */
function normalizeCardType(cardType) {
  return (cardType || '').toString().toUpperCase()
}
