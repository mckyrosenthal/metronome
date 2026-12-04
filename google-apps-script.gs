/**
 * Stage Metronome — 2-Way Google Sheets Sync (Google Apps Script)
 *
 * Setup (one-time, ~2 minutes):
 * 1. Open your personal "Stage Metronome Setlists" Google Sheet.
 * 2. Click Extensions -> Apps Script.
 * 3. Delete any starter code, paste this entire file, and change SECRET_PIN below.
 * 4. Click Deploy -> New deployment -> Select type: Web app.
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 5. Click Deploy, authorize when prompted, and copy the Web app URL (ends in /exec).
 * 6. In Stage Metronome -> Google Sheet Sync -> Set URL, paste that URL + your PIN.
 */

const SECRET_PIN = '1234'; // <-- Change this to your own short PIN before deploying!

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getMasterSheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  return ss.getSheets()[0];
}

function getHeaderMap(headerRow) {
  const map = {};
  for (let i = 0; i < headerRow.length; i += 1) {
    const key = String(headerRow[i] || '').trim().toLowerCase();
    if (key) map[key] = i;
  }
  return map;
}

/**
 * GET: Returns all songs from the sheet as JSON for instant pull.
 */
function doGet(e) {
  try {
    const pin = (e && e.parameter && e.parameter.pin) ? String(e.parameter.pin).trim() : '';
    if (SECRET_PIN && pin !== SECRET_PIN) {
      return jsonResponse({ ok: false, error: 'Invalid Sync PIN.' });
    }

    const sheet = getMasterSheet();
    const values = sheet.getDataRange().getValues();
    if (values.length < 2) {
      return jsonResponse({ ok: true, rows: [] });
    }

    const h = getHeaderMap(values[0]);
    const rows = [];

    for (let r = 1; r < values.length; r += 1) {
      const row = values[r];
      const title = h.title !== undefined ? String(row[h.title] || '').trim() : '';
      if (!title) continue;

      rows.push({
        setlist: h.setlist !== undefined ? String(row[h.setlist] || '').trim() : sheet.getName(),
        title: title,
        bpm: h.bpm !== undefined ? Number(row[h.bpm]) : 120,
        meter: h.meter !== undefined ? String(row[h.meter] || '4/4').trim() : '4/4',
        subdivision: h.subdivision !== undefined ? String(row[h.subdivision] || 'off').trim().toLowerCase() : 'off',
        accents: h.accents !== undefined ? String(row[h.accents] || '').trim() : '',
        notes: h.notes !== undefined ? String(row[h.notes] || '').trim() : '',
      });
    }

    return jsonResponse({ ok: true, rows: rows });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

/**
 * POST: Updates an existing song row in place (matched by setlist + title) or appends a new row.
 * Sent as text/plain to avoid browser CORS preflight issues with Google Apps Script.
 */
function doPost(e) {
  try {
    const payload = JSON.parse(e.postData.contents);
    const pin = String(payload.pin || '').trim();
    if (SECRET_PIN && pin !== SECRET_PIN) {
      return jsonResponse({ ok: false, error: 'Invalid Sync PIN.' });
    }

    if (payload.action !== 'upsert_song' || !payload.song) {
      return jsonResponse({ ok: false, error: 'Unsupported action.' });
    }

    const sheet = getMasterSheet();
    const values = sheet.getDataRange().getValues();
    if (values.length === 0) {
      sheet.appendRow(['setlist', 'title', 'bpm', 'meter', 'subdivision', 'accents', 'notes']);
    }

    const headerRow = sheet.getRange(1, 1, 1, Math.max(7, sheet.getLastColumn())).getValues()[0];
    const h = getHeaderMap(headerRow);

    const setlistName = String(payload.setlist || sheet.getName()).trim();
    const matchTitle = String(payload.matchTitle || payload.song.title || '').trim().toLowerCase();
    const matchSetlist = setlistName.toLowerCase();

    const s = payload.song;
    const newRowData = [
      setlistName,
      String(s.title || '').trim(),
      Number(s.bpm) || 120,
      String(s.meter || '4/4').trim(),
      String(s.subdivision || 'off').trim().toLowerCase(),
      Array.isArray(s.beatStates) ? s.beatStates.join('|') : String(s.accents || ''),
      String(s.notes || '').trim(),
    ];

    // Search for existing row matching setlist + title
    const allRows = sheet.getDataRange().getValues();
    for (let r = 1; r < allRows.length; r += 1) {
      const rowSetlist = h.setlist !== undefined ? String(allRows[r][h.setlist] || '').trim().toLowerCase() : matchSetlist;
      const rowTitle = h.title !== undefined ? String(allRows[r][h.title] || '').trim().toLowerCase() : '';
      if (rowSetlist === matchSetlist && rowTitle === matchTitle) {
        sheet.getRange(r + 1, 1, 1, newRowData.length).setValues([newRowData]);
        return jsonResponse({ ok: true, result: 'updated', row: r + 1 });
      }
    }

    // Not found -> append as a new row
    sheet.appendRow(newRowData);
    return jsonResponse({ ok: true, result: 'appended', row: sheet.getLastRow() });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}
