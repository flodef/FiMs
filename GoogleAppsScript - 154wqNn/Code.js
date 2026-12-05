const DATA = "Data";
const REFRESH_ROW = 1; // First refresh row 
const REFRESH_COL = 2; // Refresh column
const FORMULA_ROW = 5; // First borrow / loan formula row
const FORMULA_ROW_COUNT = 6; // Number of rows containing borrow / loan formula
const DATA_COL = 2; // First borrow / loan data column
const DATA_ROW_COUNT = 6; // Number of columns containing borrow / loan data
const DATA_COL_COUNT = 6; // Number of columns containing borrow / loan data
const DATA_COL_GAP = 0; // Number of columns between column copy data and column paste data

// LTV configuration (easy to extend)
const ltvConfig = {
  "JLP": { target: 82, max: 90 },
  "JupSOL": { target: 70, max: 80 },
  // Add more like: "anotherAsset": { target: 75, max: 85 }
};

// Add a menu into the spreasheet to manually trigger functions
function onOpen() {
  var ui = SpreadsheetApp.getUi();
  ui.createMenu('Refresh')
     .addItem('Refresh values', '_refreshValues')
     .addItem('Copy values', '_copyValues')
     .addToUi();
}

// SHOULD RUN EVERY 10 MIN
function minuteRefresh() {
  sheet = _getSheet(DATA);
  _updateFormula(sheet, REFRESH_ROW, REFRESH_COL);
  _checkErrors(sheet);
}

// SHOULD RUN ONCE AN HOUR
function hourRefresh() {
  sheet = _getSheet(DATA);
  _copyValues(sheet);
  _updateFormula(sheet, REFRESH_ROW+1, REFRESH_COL);
  _copyValues(sheet);
  _checkLTV(sheet);
}

// --------------- SUB FUNCTIONS ---------------

function _refreshValues() {
  minuteRefresh();
  hourRefresh();
}

function _copyValues(sheet) {
  sheet = _getSheet(DATA, sheet);
  const values = sheet.getRange(FORMULA_ROW, DATA_COL, DATA_ROW_COUNT, DATA_COL_COUNT).getValues();
  for (let i = 0; i < values.length; ++i) {
    const u = values[i][0]
    const v = values[i][1];
    const w = values[i][2];
    if (u != "" && !_isError(v) && !_isError(w)) {
      _setRangeValues(sheet, FORMULA_ROW+i, DATA_COL+DATA_COL_COUNT+DATA_COL_GAP, [values[i]]);
    }
  }
}

function _checkErrors(sheet) {
  sheet = _getSheet(DATA, sheet);
  const values = sheet.getRange(FORMULA_ROW, 1, FORMULA_ROW_COUNT).getValues();
  
  let hasBeenRefreshed = false;
  for (let i = 0; i < values.length; ++i) {
    const v = values[i][0];
    if (!hasBeenRefreshed && _isError(v)) {
      hasBeenRefreshed = true;
      hourRefresh();
      return;
    }
  }
}

function _checkLTV(sheet) {
  sheet = _getSheet(DATA, sheet);
  const values = sheet.getRange(FORMULA_ROW, 1, FORMULA_ROW_COUNT).getValues();
  
  let hasSentMessage = false;
  const borrowIndexes = []
  for (let i = 0; i < values.length; ++i) {
    const v = values[i][0];
    if (!hasSentMessage && !_isError(v) && v.toString().toLowerCase() === "true") {
      hasSentMessage = true;
      const isBorrow = borrowIndexes.includes(i);
      const object = isBorrow ? "Buy Asset !" : "Loan is Under Water !";
      const message = isBorrow ? "Hurry up, go buy the dip." : "Bail out quick before the boat sink."
      //_sendMessage(object, message, true); 
    }
  }
}

/**
 * Parses Jupiter Portfolio API and returns a formatted table for Google Sheets.
 *
 * Usage:
 * =JupiterPortfolioTable("wallet_address_here")
 * =JupiterPortfolioTable("wallet_address_here", TRUE)  // show headers
 */
function testJupiterPosition() { JupiterPortfolioTable("58kZBjjtHShTtXFmygr3ZT8VSU4dH28PanRAdouHbToh"); }
function JupiterPortfolioTable(input, showHeaders = false) {
  try {
    // No API key needed for these read-only endpoints (verified 2026-12).
    // If Jupiter ever requires one, it is in the password store (fims/jupiter-api-key).
    const wallet = (typeof input === "string") ? input.trim() : null;
    if (!wallet) return [["#ERROR: Wallet address required"]];

    const table = [];

    if (showHeaders) {
      table.push(["Token", "Amount", "APY %", "LTV %", "Liq. Threshold"]);
    }

    // ========== 1. Earn tokens (rates) ==========
    const earnRates = {}; // assetAddress → APY in %

    try {
      const resp = UrlFetchApp.fetch("https://api.jup.ag/lend/v1/earn/tokens", {
        muteHttpExceptions: true
      });
      if (resp.getResponseCode() === 200) {
        const tokens = JSON.parse(resp.getContentText());
        tokens.forEach(t => {
          const addr = t.assetAddress || t.address;
          if (addr) {
            const apr = (Number(t.totalRate) || 0) / 10000;
            earnRates[addr] = apr > 0 ? (Math.pow(1 + apr / 365, 365) - 1) * 100 : 0;
          }
        });
      }
    } catch (e) {}

    // ========== 2. Earn positions ==========
    try {
      const resp = UrlFetchApp.fetch(
        `https://api.jup.ag/lend/v1/earn/positions?users=${wallet}`,
        { muteHttpExceptions: true }
      );
      if (resp.getResponseCode() === 200) {
        const positions = JSON.parse(resp.getContentText());
        positions.forEach(pos => {
          const token = pos.token || {};
          const addr = token.assetAddress || token.address;
          const symbol = (token.asset && token.asset.symbol) || token.symbol || "?";
          const decimals = token.decimals || 6;

          const amount = Number(pos.underlyingAssets || 0) / Math.pow(10, decimals);
          if (amount <= 0.01) return;

          const apy = earnRates[addr] || (function() {
            const apr = (Number(token.totalRate) || 0) / 10000;
            return apr > 0 ? (Math.pow(1 + apr / 365, 365) - 1) * 100 : 0;
          })();

          table.push([
            symbol,
            amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
            apy.toFixed(2) + "%",
            "",
            "",   // no LTV for pure Earn
          ]);
        });
      }
    } catch (e) {}

    // ========== 3. Borrow positions ==========
    try {
      const resp = UrlFetchApp.fetch(
        `https://api.jup.ag/lend/v1/borrow/positions?users=${wallet}`,
        { muteHttpExceptions: true }
      );
      if (resp.getResponseCode() === 200) {
        const positions = JSON.parse(resp.getContentText());

        positions.forEach(pos => {
          const vault = pos.vault || {};
          const supplyToken = vault.supplyToken || {};
          const borrowToken = vault.borrowToken || {};

          const supplyDecimals = supplyToken.decimals || 9;
          const borrowDecimals = borrowToken.decimals || 6;

          const supplyAmount = Number(pos.supply || 0) / Math.pow(10, supplyDecimals);
          const borrowAmount = Number(pos.borrow || 0) / Math.pow(10, borrowDecimals);

          if (supplyAmount <= 0.01 && borrowAmount <= 0.01) return;

          const supplySymbol = supplyToken.symbol || "?";
          const borrowSymbol = borrowToken.symbol || "?";

          const supplyPrice = Number(supplyToken.price) || 0;
          const borrowPrice = Number(borrowToken.price) || 1;

          const supplyUsd = supplyAmount * supplyPrice;
          const borrowUsd = borrowAmount * borrowPrice;

          // Current LTV
          const ltv = supplyUsd > 0 ? (borrowUsd / supplyUsd * 100) : 0;

          // Liq. Threshold (ex: 900 → 90%)
          const liqThreshold = (Number(vault.liquidationThreshold) || 0) / 10;

          // APYs
          const supplyApr = (Number(supplyToken.stakingApr) || 0) / 10000;
          const borrowApr = (Number(vault.borrowRate) || 0) / 10000;
          const supplyApy = supplyApr > 0 ? (Math.pow(1 + supplyApr / 365, 365) - 1) * 100 : 0;
          const borrowApy = borrowApr > 0 ? (Math.pow(1 + borrowApr / 365, 365) - 1) * 100 : 0;

          // --- Collateral row ---
          if (supplyAmount > 0.01) {
            table.push([
              supplySymbol,
              supplyAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
              supplyApy.toFixed(2) + "%",
              liqThreshold.toFixed(0) + "%",
              ltv.toFixed(2) + "%",
            ]);
          }

          // --- Debt row ---
          if (borrowAmount > 0.01) {
            table.push([
              borrowSymbol + " " + supplySymbol,
              borrowAmount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
              (-borrowApy).toFixed(2) + "%",
              "",
              "",  // LTV already shown on collateral
            ]);
          }
        });
      }
    } catch (e) {}

    return table.length > (showHeaders ? 1 : 0)
      ? table
      : [["#ERROR: No positions found"]];

  } catch (e) {
    return [["#ERROR: " + e.message]];
  }
}

/**
 * Gets Kamino deposit amounts + APY (and more) for token(s).
 *
 * Usage:
 * =KaminoPosition("WALLET_ADDRESS", "USDG")
 * =KaminoPosition(A1, B1)
 * 
 * For multiple tokens: =KaminoPosition(A1, "USDG,USDC,USDT")
 * 
 * With headers: =KaminoPosition(A1, "USDG", TRUE)
 */
function testKaminoPosition() { KaminoPosition("58kZBjjtHShTtXFmygr3ZT8VSU4dH28PanRAdouHbToh", "USDG"); }
function KaminoPosition(wallet, tokenSymbols, showHeaders = false) {
  if (!wallet || !tokenSymbols) return [["#ERROR: Missing wallet or token symbols"]];

  const marketAddress = "47tfyEG9SsdEnUm9cw5kY9BXngQGqu3LBoop9j5uTAv8";

  try {
    const obligUrl = `https://api.kamino.finance/kamino-market/${marketAddress}/users/${wallet.trim()}/obligations`;
    const obligResponse = UrlFetchApp.fetch(obligUrl, { muteHttpExceptions: true });
    if (obligResponse.getResponseCode() !== 200) {
      return [["#ERROR: fetching obligations failed"]];
    }
    const obligationsData = JSON.parse(obligResponse.getContentText());

    const metricsUrl = `https://api.kamino.finance/kamino-market/${marketAddress}/reserves/metrics`;
    const metricsResponse = UrlFetchApp.fetch(metricsUrl, { muteHttpExceptions: true });
    if (metricsResponse.getResponseCode() !== 200) {
      return [["#ERROR: fetching metrics failed"]];
    }
    const reserves = JSON.parse(metricsResponse.getContentText());

    const reserveByAddr = {};
    reserves.forEach(r => { reserveByAddr[r.reserve] = r; });

    // Dépôts user : state.deposits
    const userDeposits = [];
    const list = Array.isArray(obligationsData) ? obligationsData : [];
    list.forEach(obl => {
      ((obl.state && obl.state.deposits) || []).forEach(d => {
        const raw = Number(d.depositedAmount || 0);
        if (raw > 0 && d.depositReserve && d.depositReserve.indexOf("11111111") !== 0) {
          userDeposits.push({ reserve: d.depositReserve, amountRaw: raw });
        }
      });
    });

    const tokens = tokenSymbols.toString().toUpperCase().split(",").map(t => t.trim());
    const results = [];
    if (showHeaders) {
      results.push(["Asset", "Deposit Amount", "APY"]);
    }

    for (const tokenSymbol of tokens) {
      const candidates = reserves
        .filter(r => (r.liquidityToken || "").toUpperCase() === tokenSymbol)
        .sort((a, b) => Number(b.totalSupplyUsd || 0) - Number(a.totalSupplyUsd || 0));

      let reserve = null;
      let amountRaw = 0;

      for (const ud of userDeposits) {
        const r = reserveByAddr[ud.reserve];
        if (r && (r.liquidityToken || "").toUpperCase() === tokenSymbol) {
          reserve = r;
          amountRaw = ud.amountRaw;
          break;
        }
      }
      if (!reserve) reserve = candidates[0] || null;

      if (!reserve) {
        results.push([tokenSymbol, "Token not found", ""]);
        continue;
      }

      // Si pas de dépôt user sur ce token, amount = 0 (APY du pool principal quand même)
      if (!amountRaw) {
        const ud = userDeposits.find(x => reserveByAddr[x.reserve] &&
          (reserveByAddr[x.reserve].liquidityToken || "").toUpperCase() === tokenSymbol);
        if (ud) amountRaw = ud.amountRaw;
      }

      const apy = Number(reserve.supplyApy || 0) * 100;
      // depositedAmount is in COLLATERAL (kToken) units — the underlying
      // token amount is raw / collateralExchangeRate, like Kamino shows.
      const rate = _kaminoExchangeRate(reserve.reserve, marketAddress);
      const amount = amountRaw / 1e6 / rate; // stables = 6 decimals

      results.push([
        tokenSymbol,
        Number(amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 }),
        apy.toFixed(2) + "%"
      ]);
    }

    return results.length ? results : [["#ERROR: No positions found"]];
  } catch (e) {
    return [["#ERROR: " + e.message]];
  }
}

/** Latest collateral exchange rate for a reserve (1 if unavailable). */
function _kaminoExchangeRate(reserveAddress, marketAddress) {
  try {
    const url = `https://api.kamino.finance/kamino-market/${marketAddress}/reserves/${reserveAddress}/metrics/history`;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) return 1;
    const history = (JSON.parse(res.getContentText()).history) || [];
    const last = history[history.length - 1];
    const rate = last && last.metrics ? Number(last.metrics.exchangeRate) : NaN;
    return rate > 0 ? rate : 1;
  } catch (e) {
    return 1;
  }
}


/** Helper */
function getSymbol(address, tokenInfo) {
  if (!address) return "Unknown";
  if (tokenInfo && tokenInfo.solana && tokenInfo.solana[address] && tokenInfo.solana[address].symbol) {
    return tokenInfo.solana[address].symbol;
  }
  return address.slice(0, 8) + "...";
}

/** Helper to get token symbol */
function getSymbol(address, tokenInfo) {
  if (!address) return "Unknown";
  if (!tokenInfo?.solana?.[address]) return address.slice(0, 8) + "...";
  return tokenInfo.solana[address].symbol || "Unknown";
}

/** Helper to get token symbol */
function getSymbol(address, tokenInfo) {
  if (!tokenInfo?.solana?.[address]) return address.slice(0, 8) + "...";
  return tokenInfo.solana[address].symbol || "Unknown";
}

/**
 * Gross deposited amount for a member — deposits ONLY, withdrawals do NOT
 * reduce the invested base. A member who exited with profits keeps a
 * positive ratio denominator (Profit = Total - net Invested stays correct,
 * the ratio must divide by capital actually put at risk).
 * Usage: =J/memberDeposits(B3) instead of =J/I for the profit ratio.
 */
function memberDeposits(memberName) {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('TransactionsView');
  if (!sheet || !memberName) return 0;
  const rows = sheet.getDataRange().getValues();
  let total = 0;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][1] === memberName) total += Number(rows[i][3]) || 0; // col B = member, col D = deposits
  }
  return total;
}

/**
 * Rewrites the Portfolio profit-ratio column to use gross deposits
 * (memberDeposits) as denominator instead of net Invested — fixes the
 * negative ratio for members who exited with profits (e.g. Bloopsy).
 * Run once from the editor. Bound script edits its own sheet: no OAuth needed.
 */
function fixProfitRatios() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Portfolio');
  const last = sheet.getLastRow();
  for (let row = 3; row <= last; row++) { // data starts at row 3
    const member = sheet.getRange(row, 2).getValue(); // col B = member name
    if (!member) continue;
    sheet.getRange(row, 11).setFormula('=J' + row + '/memberDeposits($B' + row + ')'); // col K = ratio
  }
}
