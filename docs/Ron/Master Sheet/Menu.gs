/**
 * Menu.gs - Main Menu System
 *
 * Entry point for the Card Tools add-on menu system.
 * Creates the unified toolbar menu and provides help dialogs.
 *
 * Dependencies:
 * - CardParser.gs (for splitCardNames function)
 * - ScryfallAPI.gs (for updateCardPrintingsToCopyMenu, clearOutputRange functions)
 * - SerialLinks.gs (for buildSerialLinks function)
 * - Code.gs (for main processing workflow functions)
 */

/**
 * Creates unified Card Tools menu when spreadsheet opens.
 * This is the ONLY onOpen() function in the project to avoid conflicts.
 *
 * Menu Structure:
 * - Main Workflow (Parse → Search → Re-search)
 * - Utility Functions (Progress, Clear, Settings)
 * - Legacy Workflow (3-step process)
 * - Help & About
 */
function onOpen() {
  const ui = SpreadsheetApp.getUi()

  ui.createMenu('Card Tools')
    // === PRIMARY WORKFLOW ===
    .addItem('1️⃣ Parse Card Names', 'parseAllCardNames')
    .addItem('➕ Parse Unparsed Rows Only', 'parseUnparsedRows')
    .addItem('🔗 Extract Hyperlinks', 'extractHyperlinks')
    .addItem('🖼️ Parse & Update Reprint Images', 'parseAndUpdateReprintImages')
    .addItem('🔽 Update Selected Reprints', 'parseAndUpdateReprintImagesFromSelection')
    .addSeparator()

    .addItem('2️⃣ Search Scryfall', 'startProcessing')
    .addItem('🔽 Search from Current Row', 'searchFromCurrentRow')
    .addSeparator()

    .addItem('🔁 Re-search Single Card', 'researchSingleCard')
    .addItem('⚠️ Re-search All Ambiguous', 'researchAmbiguousCards')
    .addItem('🎁 Re-search All Ambiguous (Include Promos)', 'researchAmbiguousCardsIncludePromos')
    .addSeparator()

    // === UTILITIES ===
    .addItem('📊 View Progress', 'showProgress')
    .addItem('🧹 Clear Library Sheet', 'clearLibrarySheet')
    .addItem('🧹 Clear Parsed Data', 'clearParsedData')
    .addItem('🔤 Check Name Mismatches', 'checkNameMismatches')
    .addSeparator()

    .addItem('🔄 Update Valid Sets from Scryfall', 'updateValidSetsFromScryfall')
    .addSeparator()

    // === DUPLICATE FINDER ===
    .addSubMenu(
      ui
        .createMenu('🔍 Duplicate Finder')
        .addItem('👀 Preview Duplicates', 'previewDuplicates')
        .addItem('🔍 Find All Duplicates', 'findAllDuplicates')
        .addItem('🔍 Find Duplicates in Current Sheet', 'findDuplicatesInCurrentSheet')
        .addSeparator()
        .addItem('🧹 Clear Duplicates Sheet', 'clearDuplicatesSheet')
    )
    .addSeparator()

    // === LEGACY WORKFLOW ===
    .addSubMenu(
      ui
        .createMenu('📦 Legacy Workflow')
        .addItem('1. Split Card Names', 'splitCardNames')
        .addItem('2. Update Card Printings…', 'updateCardPrintingsToCopyMenu')
        .addItem('3. Build Serial Links', 'buildSerialLinks')
        .addSeparator()
        .addItem('Clear Output (B2:S)', 'clearOutputRange')
    )
    .addSeparator()

    // === HELP ===
    .addItem('📖 About Card Tools', 'showAboutDialog')
    .addToUi()
}

/**
 * Shows information dialog about the Card Tools.
 */
function showAboutDialog() {
  const ui = SpreadsheetApp.getUi()

  const html = `
    <div style="font-family: Arial, sans-serif; padding: 15px;">
      <h2 style="color: #1a73e8; margin-top: 0;">Card Search Tools</h2>
      
      <h3>📝 Recommended Workflow:</h3>
      <ol>
        <li><strong>Parse Card Names</strong> - Split raw card text into structured data</li>
        <li><strong>Fetch from Scryfall</strong> - Enrich with Scryfall API data</li>
        <li><strong>Build Links</strong> - Create cross-references to final sheets</li>
      </ol>
      
      <h3>🛠️ Available Tools:</h3>
      <ul>
        <li><strong>Split Card Names:</strong> Extracts card names, set codes, collector numbers, and border styles from raw text</li>
        <li><strong>Update Card Printings:</strong> Queries Scryfall API for complete card information</li>
        <li><strong>Clear Output:</strong> Clears the output range (columns B2:S)</li>
        <li><strong>Build Serial Links:</strong> Creates hyperlinks to final inventory sheets based on serial prefixes</li>
      </ul>
      
      <h3>📚 Documentation:</h3>
      <p>See <code>OPTIMIZATION_SUMMARY.md</code> for detailed technical documentation.</p>
      
      <h3>📁 File Structure:</h3>
      <ul style="font-size: 12px;">
        <li><code>Menu.gs</code> - This menu system</li>
        <li><code>CardParser.gs</code> - Card name parsing logic</li>
        <li><code>ScryfallAPI.gs</code> - Scryfall API integration</li>
        <li><code>SerialLinks.gs</code> - Serial link building</li>
      </ul>
      
      <p style="margin-top: 20px; padding-top: 10px; border-top: 1px solid #ddd; color: #666; font-size: 12px;">
        <strong>Version:</strong> 2.0 (Restructured)<br>
        <strong>Last Updated:</strong> October 2025
      </p>
    </div>
  `

  const htmlOutput = HtmlService.createHtmlOutput(html).setWidth(550).setHeight(500)

  ui.showModalDialog(htmlOutput, 'About Card Tools')
}

/**
 * Alternative: Flat menu structure (no submenus)
 *
 * To use this instead:
 * 1. Comment out the onOpen() function above (lines 16-40)
 * 2. Uncomment this function below
 */
/*
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Card Tools')
    .addItem('1️⃣ Split Card Names', 'splitCardNames')
    .addSeparator()
    .addItem('2️⃣ Update Card Printings…', 'updateCardPrintingsToCopyMenu')
    .addItem('2️⃣ Clear Output Range', 'clearOutputRange')
    .addSeparator()
    .addItem('3️⃣ Build Serial Links', 'buildSerialLinks')
    .addSeparator()
    .addItem('📖 About', 'showAboutDialog')
    .addToUi()
}
*/
