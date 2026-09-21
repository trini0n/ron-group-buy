---
created: 2026-09-21T11:41:29-07:00
title: Update image links for reprinted cards in Master Sheet
area: docs
severity: minor
files:
  - docs/Ron/Master Sheet/Code.gs
  - docs/Ron/Master Sheet/GooglePhotosUrl.gs
  - docs/Ron/Master Sheet/CardParser.gs
  - docs/Ron/Master Sheet/Menu.gs
---

## Problem

When the vendor reprints an existing card, they often have a new/updated image (Google Photos URL)
for it. Currently, the Master Sheet Apps Script workflow only handles **new** cards — pasting into
"New Cards (Raw)", parsing, Scryfall lookup, and writing to Library sheets. There is no workflow to
update the `Ron Print` column (Col W) of **existing** Library entries with a new image URL when the
vendor provides an updated photo for a reprint.

Additionally, there's a known architectural gap: `createLibraryRow()` in Code.gs generates only
22 columns (A–V) and never transfers the extracted image URL from Raw Col R into Library Col W
(`Ron Print`). This means even new card workflows don't automatically populate Ron Print.

The web app sync reads `row['Ron Print']` to set `ron_image_url` in the database, so any image
update solution must ensure Col W is populated in the Library sheets.

## Brainstormed Solutions

### Option A: "Update Image" Menu Action (Manual, Targeted)

**How it works:**
1. User pastes the updated card text (with new embedded Google Photos link) into "New Cards (Raw)"
2. Parser extracts the image URL into Raw Col R as usual
3. New menu item `🖼️ Update Image for Existing Card` triggered from the Raw row
4. Script looks up the card's Serial in the Library sheet (using set code + collector # + language)
5. Overwrites Library Col W (`Ron Print`) with the new direct image URL

**Pros:** Simple, explicit user control, minimal risk of accidental overwrites
**Cons:** Manual per-card, doesn't scale for batch reprints

**Implementation touches:**
- `Code.gs`: New function `updateExistingCardImage()` — reads Raw row, finds Library match, writes Col W
- `Menu.gs`: Add menu item under Card Tools

---

### Option B: "Batch Image Refresh" from Raw Sheet (Semi-Automated)

**How it works:**
1. User pastes a batch of reprinted card entries (with new image links) into "New Cards (Raw)"
2. Parser runs as normal, extracting image URLs into Raw Col R
3. New menu item `🖼️ Batch Update Reprint Images` processes all unparsed/new Raw rows
4. For each row, script checks if a matching card already exists in the Library (by set+collector#+lang or by Serial)
5. If match found: updates Library Col W with the new image, marks Raw row as `IMAGE_UPDATED`
6. If no match: leaves the row for the normal new-card workflow

**Pros:** Handles batch reprints efficiently, integrates with existing parse flow
**Cons:** Needs clear status tracking to avoid confusion with new-card flow

**Implementation touches:**
- `Code.gs`: New function `batchUpdateReprintImages()` with matching logic
- `Code.gs`: Extend `RAW_COLS` status values to include `IMAGE_UPDATED`
- `Menu.gs`: Add menu item
- Consider: reuse `researchSingleCard()` matching logic

---

### Option C: Dedicated "Image Update" Sheet/Tab (Cleanest Separation)

**How it works:**
1. New sheet tab: `Image Updates` with columns: Serial | Card Name | Set | New Image URL | Status
2. User pastes card entries (with embedded links) into this sheet, or manually enters Serial + new URL
3. Menu item `🖼️ Process Image Updates` iterates the sheet:
   - Extracts/converts Google Photos URL via `convertHyperlinkToDirectUrl()`
   - Looks up Serial in the appropriate Library sheet (H-, N-, F- prefix routing from SerialLinks.gs)
   - Writes the new image URL to Library Col W
   - Marks as `UPDATED` in the Image Updates sheet

**Pros:** Clean separation from new-card workflow, audit trail, batch-friendly
**Cons:** New sheet to manage, slight workflow overhead

**Implementation touches:**
- New file: `ImageUpdater.gs` (self-contained module)
- `Menu.gs`: Add menu items
- Reuse `GooglePhotosUrl.gs` conversion and `SerialLinks.gs` serial-prefix routing

---

### Option D: Auto-Detect During Normal Processing (Most Automated)

**How it works:**
1. Modify `processCardsBatched()` / `researchSingleCard()` in Code.gs
2. When a Raw row matches an existing Library entry (by set+collector#+lang):
   - Compare the Raw Col R image URL with Library Col W
   - If different and non-empty: auto-update Library Col W
   - Log the update in Raw Col Q or a status note
3. Effectively makes the existing new-card pipeline also serve as an image-update pipeline

**Pros:** Zero extra workflow — "just paste and process"
**Cons:** Risk of unintended overwrites, harder to audit, conflates two operations

**Implementation touches:**
- `Code.gs`: Modify `createLibraryRow()` to include Col W (fixes existing gap)
- `Code.gs`: Add image-comparison logic in `researchSingleCard()` / `updateLibraryRow()`
- Consider: add a confirmation prompt or dry-run mode

---

### Option E: Hybrid — Fix the Gap + Add Targeted Update (Recommended)

**How it works — two changes:**

**Part 1 — Fix the existing gap:**
- Extend `createLibraryRow()` in Code.gs to map Raw Col R → Library Col W (`Ron Print`)
- This ensures ALL new cards get their vendor image automatically going forward

**Part 2 — Add "Update Reprint Images" workflow:**
- New function in Code.gs (or new `ImageUpdater.gs`) for updating existing Library entries
- User pastes reprinted card entries into Raw, runs `🖼️ Update Reprint Images`
- Script matches by set+collector#+lang against Library, updates Col W if match found
- Non-matches go through normal new-card flow
- Add status tracking: `IMAGE_UPDATED` vs `PARSED` vs new

**Pros:** Fixes a real bug AND adds the new capability, clean separation of concerns
**Cons:** Slightly more implementation work upfront

**Implementation touches:**
- `Code.gs`: Fix `createLibraryRow()` to include Col 23 (W)
- `Code.gs` or new `ImageUpdater.gs`: Reprint image update function
- `Menu.gs`: Add menu item(s)
- `GooglePhotosUrl.gs`: Already has all needed conversion utilities

---

## Key Technical Considerations

1. **Matching strategy**: Set Code + Collector # + Language is the most reliable composite key (used by DuplicateFinder.gs). Serial prefix routing (H-/N-/F-) determines which Library sheet to update.

2. **Google Photos URL conversion**: `GooglePhotosUrl.gs` already handles `photos.app.goo.gl` → `lh3.googleusercontent.com` conversion. Any solution should reuse `convertHyperlinkToDirectUrl()`.

3. **Rate limiting**: Google Photos URL conversion uses `UrlFetchApp.fetch()` with a 500ms delay. Batch operations need the same throttling (already in `convertGooglePhotoUrlsBatch()`).

4. **Web app sync dependency**: The web app reads `row['Ron Print']` → `ron_image_url`. After updating Library Col W, a resync-images or full sync on the web app side may be needed to propagate changes to the database.

5. **Audit trail**: Consider logging image changes (old URL → new URL, timestamp) in a notes column or separate log sheet for accountability.
