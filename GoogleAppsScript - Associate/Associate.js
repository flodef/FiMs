/* global GmailApp, FR, FC, FM, SpreadsheetApp, CacheService, _getSheet, _sendMessage, 
_toDate, _insertFirstRow, _round, _copySheetFromModel, _toStringDate, _setRangeValues,
_isLoading, _isError, _updateFormula, _copyFormula, _isSubHour */
/* exported onOpen, updateAssociate, sendCharity, reminderNewsLetter, updateValue, 
checkValue */

// PORTFOLIO COLS
const INDEX_COL = 1; // Should be the "Index" column
const INVESTED_COL = 9; // Should be the "Invested" column
const DATA_COL = 20; // Should be the column containing the formula to copy

// SHEET NAMES
const ASSMODEL = "AssociateModel"; // The "AssociateModel" sheet name
const PORTFOLIO = "Portfolio"; // The "Portfolio" sheet name

// MISC
const PRICE_UPDATE = 10; // Number of minutes between price updates

// Add a menu into the spreadsheet to manually trigger functions
function onOpen() {
  var ui = SpreadsheetApp.getUi();
  ui.createMenu("Update")
    .addItem("Update values", "updateValue")
    .addItem("Update associates", "updateAssociate")
    .addToUi();
}

// SHOULD RUN ONCE AN HOUR
function updateValue() {
  // Modify the cell to update the formula and load fresh data
  const sheet = _getSheet(PORTFOLIO);
  _updateFormula(sheet, 1, DATA_COL + 1);

  // Set an update flag into the cache
  const cache = CacheService.getScriptCache();
  cache.put("update", true);
}

// SHOULD RUN ONCE A MINUTE
function checkValue() {
  // Check if there is an update flag indicating to update
  const cache = CacheService.getScriptCache();
  const shouldUpdate = cache.get("update");

  if (_isSubHour(PRICE_UPDATE, 0) || shouldUpdate) {
    cache.remove("update");

    const sheet = _getSheet(PORTFOLIO);
    const lr = sheet.getMaxRows();
    const lc = sheet.getMaxColumns();

    // Cache the data previously fetched
    const cols = lc - DATA_COL + 1;
    const rows = lr - 1;
    const val = sheet.getRange(FR, DATA_COL, rows, cols).getValues();
    for (let i = 0; i < rows; ++i) {
      const v = val[i][0];
      if (v.toString().trim() && !_isLoading(v) && !_isError(v)) {
        const dataCache = [];
        for (let j = 0; j < cols; ++j) {
          const data = val[i][j];
          if (data) {
            dataCache.push(data);
          }
        }
        sheet.getRange(FR + i, DATA_COL - 1).setValue(dataCache.join("|"));
      } else {
        const range = sheet.getRange(FR + i, DATA_COL);
        const formula = range.getFormula();
        if (formula) {
          range.setValue(v);
        } else {
          _copyFormula(sheet.getRange(1, DATA_COL), range);
        }
      }
    }
  }
}

// SHOULD RUN ONCE A DAY
function updateAssociate() {
  // Update the associates from the db
  const portfolioSheet = _getSheet(PORTFOLIO);
  _updateFormula(portfolioSheet, 1, DATA_COL + 2);

  // Retrieve associate main data
  const data = portfolioSheet.getSheetValues(FR + 1, FC, -1, -1); // Skip the first row as it's FiMs

  for (let i = 0; i < data.length; ++i) {
    // Retrieve associate account data
    const invested = data[i][INVESTED_COL - 1];

    if (invested > 0) {
      const index = data[i][INDEX_COL - 1];

      // If the sheet does not exist, create a new associate sheet from the model
      const sheet = _copySheetFromModel(index, ASSMODEL);
      const lc = sheet.getMaxColumns();
      sheet.getRange(FR, lc).setValue(index);
      // sheet.hideColumns(lc);

      const array = sheet.getSheetValues(FR, FC, 2, -1);

      // Do a copy only if it is the first day of the month and the copy has not already been done
      if (
        new Date(array[0][0]).getDate() == 1 && // first day of the month
        (_toStringDate(array[0][0]) != _toStringDate(array[1][0]) || // copy not done
          array[1][0].toString() === '') // first month ever
      ) {
          _insertFirstRow(sheet, null, true);
        _setRangeValues(sheet, FR + 1, FC, [array[0]]); // Copy only values into previous row (archive)

        const date = _toDate(); // Get date without hours
        sheet.getRange(FR + 1, FC).setValue(date); // Update the previous month date
      }
    }
  }
}

