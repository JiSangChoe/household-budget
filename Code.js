/**
 * 공동 편집형 가계부 웹앱 (Google Apps Script) - I/O 최적화 버전
 * - 실행 모드: USER_ACCESSING (웹 앱에 액세스하는 사용자)
 * - 데이터 저장소: 소유자 최초 접속 시 자동 생성되는 단일 Google 스프레드시트 (SPREADSHEET_ID 공유)
 * - 허용 사용자 및 관리자 권한: Script Properties(ALLOWED_USERS_JSON)에서 관리 (시트 변조 불가)
 * - 모든 조회·등록·수정·삭제 서버 함수에서 이메일 식별 및 허용 목록 권한을 엄격 검증
 * - 시트 초기화/급여/리비전 캐싱 및 메모리 내 합산으로 중복 시트 읽기 최소화
 */

const APP_CONFIG = {
  SPREADSHEET_NAME: '공동 가계부 데이터',
  PROP_KEYS: {
    SPREADSHEET_ID: 'SPREADSHEET_ID',
    ALLOWED_USERS: 'ALLOWED_USERS_JSON',
    OWNER_EMAIL: 'OWNER_EMAIL'
  },
  SHEETS: {
    MONTHS: 'Months',
    ITEMS: 'Items',
    SYNC: 'SyncMeta',
    LOGS: 'ActivityLog'
  },
  CACHE_KEYS: {
    REVISION: 'budget_sync_revision_v1',
    META: 'budget_sync_meta_v1',
    SHEETS_READY_PREFIX: 'budget_sheets_ready_v3_',
    SALARY_PREFIX: 'budget_salary_v1_'
  },
  MAX_ACTIVITY_LOGS: 200,
  LOCK_TIMEOUT_MS: 15000
};

const SHEET_HEADERS = {
  Months: ['month', 'salary', 'memo', 'updatedAt', 'updatedBy'],
  Items: ['id', 'month', 'parentId', 'name', 'type', 'amount', 'computedAmount', 'date', 'memo', 'sortOrder', 'updatedAt', 'updatedBy', 'expenseGroup', 'essentiality', 'paymentMethod', 'color'],
  SyncMeta: ['key', 'value'],
  ActivityLog: ['revision', 'timestamp', 'user', 'month', 'action', 'detail']
};

/**
 * 웹앱 진입점
 */
function doGet(e) {
  const template = HtmlService.createTemplateFromFile('Index');
  const defaultMonth = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM');
  const bootData = {
    defaultMonth: defaultMonth,
    authorized: false,
    authReason: '',
    detectedEmail: '',
    errorMessage: '',
    user: null,
    initialState: null
  };

  try {
    const auth = authorizeActiveUser_();
    bootData.authorized = auth.authorized;
    bootData.authReason = auth.reason || '';
    bootData.detectedEmail = auth.detectedEmail || '';
    bootData.user = auth.user || null;

    if (auth.authorized) {
      bootData.initialState = buildBudgetState_(defaultMonth, auth.user);
    }
  } catch (err) {
    bootData.authorized = false;
    bootData.authReason = (err && err.code) ? err.code : 'INIT_ERROR';
    bootData.errorMessage = String(err && err.message ? err.message : err);
  }

  template.bootJson = JSON.stringify(bootData);

  return template
    .evaluate()
    .setTitle('공동 가계부')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

function setupProject(existingSpreadsheetId) {
  const admin = requireAdmin_();
  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const props = PropertiesService.getScriptProperties();
    if (existingSpreadsheetId && String(existingSpreadsheetId).trim()) {
      const cleanId = String(existingSpreadsheetId).trim();
      const ss = SpreadsheetApp.openById(cleanId);
      props.setProperty(APP_CONFIG.PROP_KEYS.SPREADSHEET_ID, ss.getId());
      CacheService.getScriptCache().remove(APP_CONFIG.CACHE_KEYS.SHEETS_READY_PREFIX + ss.getId());
    }
    const ss = ensureSpreadsheet_(admin, true);
    return {
      ok: true,
      spreadsheetId: ss.getId(),
      spreadsheetUrl: ss.getUrl(),
      name: ss.getName(),
      owner: admin.email
    };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * 인증 및 Script Properties 기반 허용 사용자 / 관리자 권한 관리
 * ========================================================================== */

function getActiveUserEmail_() {
  try {
    return Session.getActiveUser().getEmail() || '';
  } catch (e) {
    return '';
  }
}

function normalizeEmail_(email) {
  return String(email || '').trim().toLowerCase();
}

function readAllowedUsersFromProps_(activeEmailForBootstrap) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(APP_CONFIG.PROP_KEYS.ALLOWED_USERS);

  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed
          .filter(function (u) { return u && normalizeEmail_(u.email) !== ''; })
          .map(function (u) {
            const email = normalizeEmail_(u.email);
            return {
              email: email,
              name: String(u.name || '').trim() || email.split('@')[0],
              role: String(u.role || 'editor').toLowerCase() === 'admin' ? 'admin' : 'editor',
              active: u.active !== false,
              addedAt: String(u.addedAt || '')
            };
          });
      }
    } catch (e) {
      return [];
    }
  }

  const ownerEmail = normalizeEmail_(props.getProperty(APP_CONFIG.PROP_KEYS.OWNER_EMAIL));
  const currentEmail = normalizeEmail_(activeEmailForBootstrap);
  if (ownerEmail && currentEmail === ownerEmail) {
    const lock = LockService.getScriptLock();
    lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
    try {
      const recheck = props.getProperty(APP_CONFIG.PROP_KEYS.ALLOWED_USERS);
      if (recheck) {
        return JSON.parse(recheck);
      }
      const initialUsers = [{
        email: ownerEmail,
        name: ownerEmail.split('@')[0],
        role: 'admin',
        active: true,
        addedAt: new Date().toISOString()
      }];
      props.setProperty(APP_CONFIG.PROP_KEYS.ALLOWED_USERS, JSON.stringify(initialUsers));
      return initialUsers;
    } finally {
      lock.releaseLock();
    }
  }

  return [];
}

function writeAllowedUsersToProps_(users) {
  const sanitized = users.map(function (u) {
    const email = normalizeEmail_(u.email);
    return {
      email: email,
      name: String(u.name || '').trim() || email.split('@')[0],
      role: u.role === 'admin' ? 'admin' : 'editor',
      active: u.active !== false,
      addedAt: String(u.addedAt || new Date().toISOString())
    };
  });
  PropertiesService.getScriptProperties().setProperty(
    APP_CONFIG.PROP_KEYS.ALLOWED_USERS,
    JSON.stringify(sanitized)
  );
  return sanitized;
}

function authorizeActiveUser_() {
  const activeEmail = normalizeEmail_(getActiveUserEmail_());
  if (!activeEmail) {
    return {
      authorized: false,
      detectedEmail: '',
      reason: 'IDENTITY_UNAVAILABLE',
      user: null
    };
  }

  const users = readAllowedUsersFromProps_(activeEmail);
  const matched = users.find(function (u) {
    return u.email === activeEmail && u.active === true;
  });

  if (!matched) {
    return {
      authorized: false,
      detectedEmail: activeEmail,
      reason: 'NOT_ALLOWED',
      user: null
    };
  }

  return {
    authorized: true,
    detectedEmail: activeEmail,
    reason: '',
    user: {
      email: matched.email,
      name: matched.name,
      role: matched.role
    }
  };
}

function requireAuthorized_() {
  const auth = authorizeActiveUser_();
  if (!auth.authorized || !auth.user) {
    const msg = auth.reason === 'IDENTITY_UNAVAILABLE'
      ? 'Google 계정 이메일을 확인할 수 없어 접근이 차단되었습니다.'
      : '허용되지 않은 계정입니다. 관리자에게 접근 권한 등록을 요청해 주세요.';
    const err = new Error(msg);
    err.code = auth.reason || 'UNAUTHORIZED';
    throw err;
  }
  return auth.user;
}

function requireAdmin_() {
  const user = requireAuthorized_();
  if (user.role !== 'admin') {
    const err = new Error('관리자 권한이 필요합니다.');
    err.code = 'FORBIDDEN';
    throw err;
  }
  return user;
}

/* ============================================================================
 * Google 스프레드시트 확보 및 시트 초기화 (캐시 최적화)
 * ========================================================================== */

function ensureSpreadsheet_(user, forceCheckSheets) {
  const props = PropertiesService.getScriptProperties();
  let savedId = props.getProperty(APP_CONFIG.PROP_KEYS.SPREADSHEET_ID);
  let ss = null;
  let createdNew = false;

  if (savedId) {
    try {
      ss = SpreadsheetApp.openById(savedId);
    } catch (e) {
      const err = new Error(
        '공용 가계부 스프레드시트에 접근할 수 없습니다. 관리자에게 스프레드시트 편집자 공유 권한을 요청해 주세요.'
      );
      err.code = 'SPREADSHEET_ACCESS_DENIED';
      throw err;
    }
  } else {
    if (!user || user.role !== 'admin') {
      const err = new Error('가계부 초기 설정이 아직 완료되지 않았습니다. 관리자가 먼저 접속해 초기 설정을 완료해야 합니다.');
      err.code = 'NOT_INITIALIZED';
      throw err;
    }

    const lock = LockService.getScriptLock();
    lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
    try {
      savedId = props.getProperty(APP_CONFIG.PROP_KEYS.SPREADSHEET_ID);
      if (savedId) {
        ss = SpreadsheetApp.openById(savedId);
      } else {
        ss = SpreadsheetApp.create(APP_CONFIG.SPREADSHEET_NAME);
        props.setProperty(APP_CONFIG.PROP_KEYS.SPREADSHEET_ID, ss.getId());
        createdNew = true;
      }
    } finally {
      lock.releaseLock();
    }
  }

  // 시트 존재/헤더 검사는 CacheService로 캐싱하여 매 요청마다 8회 이상의 시트 조회 생략
  const cache = CacheService.getScriptCache();
  const readyKey = APP_CONFIG.CACHE_KEYS.SHEETS_READY_PREFIX + ss.getId();
  if (createdNew || forceCheckSheets || !cache.get(readyKey)) {
    ensureSheets_(ss, createdNew);
    cache.put(readyKey, '1', 21600);
  }
  return ss;
}

function ensureSheets_(ss, createdNew) {
  Object.keys(SHEET_HEADERS).forEach(function (sheetName) {
    let sheet = ss.getSheetByName(sheetName);
    const headers = SHEET_HEADERS[sheetName];
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
      sheet.getRange(1, 1, 1, headers.length)
        .setFontWeight('bold')
        .setBackground('#EEF2FF');
    } else if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
    } else {
      const lastCol = sheet.getLastColumn();
      if (lastCol < headers.length) {
        const maxCols = sheet.getMaxColumns();
        if (maxCols < headers.length) {
          sheet.insertColumnsAfter(maxCols, headers.length - maxCols);
        }
        const missingHeaders = headers.slice(lastCol);
        sheet.getRange(1, lastCol + 1, 1, missingHeaders.length)
          .setValues([missingHeaders])
          .setFontWeight('bold')
          .setBackground('#EEF2FF');
      }
    }
  });

  if (createdNew) {
    ['시트1', 'Sheet1'].forEach(function (name) {
      const def = ss.getSheetByName(name);
      if (def && ss.getSheets().length > 1) {
        ss.deleteSheet(def);
      }
    });
  }

  const syncSheet = ss.getSheetByName(APP_CONFIG.SHEETS.SYNC);
  if (syncSheet.getLastRow() <= 1) {
    const now = new Date().toISOString();
    syncSheet.getRange(2, 1, 4, 2).setValues([
      ['revision', '1'],
      ['lastUpdatedAt', now],
      ['lastUpdatedBy', 'system'],
      ['lastAction', '가계부가 초기화되었습니다.']
    ]);
  }
}

/* ============================================================================
 * 동기화 메타 & 활동 이력
 * ========================================================================== */

function readSyncMeta_(ss) {
  const cache = CacheService.getScriptCache();
  const cached = cache.get(APP_CONFIG.CACHE_KEYS.META);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (e) {
      // fallback to sheet
    }
  }

  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.SYNC);
  const lastRow = sheet.getLastRow();
  const map = {};
  if (lastRow > 1) {
    const rows = sheet.getRange(2, 1, lastRow - 1, 2).getValues();
    rows.forEach(function (r) {
      if (r[0]) map[String(r[0])] = String(r[1] || '');
    });
  }

  const meta = {
    revision: Math.max(1, Number(map.revision || 1)),
    lastUpdatedAt: map.lastUpdatedAt || new Date().toISOString(),
    lastUpdatedBy: map.lastUpdatedBy || 'system',
    lastAction: map.lastAction || ''
  };
  cache.put(APP_CONFIG.CACHE_KEYS.META, JSON.stringify(meta), 3600);
  cache.put(APP_CONFIG.CACHE_KEYS.REVISION, String(meta.revision), 3600);
  return meta;
}

function bumpSyncMeta_(ss, user, month, action, detail) {
  const current = readSyncMeta_(ss);
  const nextRevision = current.revision + 1;
  const now = new Date().toISOString();
  const actor = user ? (user.name || user.email) : 'system';
  const summary = detail || action;

  const syncSheet = ss.getSheetByName(APP_CONFIG.SHEETS.SYNC);
  syncSheet.getRange(2, 1, 4, 2).setValues([
    ['revision', String(nextRevision)],
    ['lastUpdatedAt', now],
    ['lastUpdatedBy', actor],
    ['lastAction', summary]
  ]);

  const meta = {
    revision: nextRevision,
    lastUpdatedAt: now,
    lastUpdatedBy: actor,
    lastAction: summary
  };

  const cache = CacheService.getScriptCache();
  cache.put(APP_CONFIG.CACHE_KEYS.META, JSON.stringify(meta), 3600);
  cache.put(APP_CONFIG.CACHE_KEYS.REVISION, String(nextRevision), 3600);

  const logSheet = ss.getSheetByName(APP_CONFIG.SHEETS.LOGS);
  logSheet.appendRow([nextRevision, now, actor, month || '', action, summary]);

  // 로그 정리는 20회마다 한 번만 수행해 쓰기 I/O 절감
  if (nextRevision % 20 === 0) {
    const totalRows = logSheet.getLastRow();
    if (totalRows > APP_CONFIG.MAX_ACTIVITY_LOGS + 1) {
      logSheet.deleteRows(2, totalRows - (APP_CONFIG.MAX_ACTIVITY_LOGS + 1));
    }
  }

  return {
    sync: meta,
    activity: {
      revision: nextRevision,
      timestamp: now,
      user: actor,
      month: month || '',
      action: action,
      detail: summary
    }
  };
}

function readRecentActivities_(ss, limit) {
  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.LOGS);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const count = Math.min(limit || 30, lastRow - 1);
  const startRow = lastRow - count + 1;
  const rows = sheet.getRange(startRow, 1, count, SHEET_HEADERS.ActivityLog.length).getValues();
  return rows.reverse().map(function (r) {
    return {
      revision: Number(r[0] || 0),
      timestamp: String(r[1] || ''),
      user: String(r[2] || ''),
      month: String(r[3] || ''),
      action: String(r[4] || ''),
      detail: String(r[5] || '')
    };
  });
}

/* ============================================================================
 * 가계부 데이터 조회 및 트리 자동 합산 (중복 읽기 제거)
 * ========================================================================== */

function sanitizeMonth_(month) {
  const m = String(month || '').trim();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return m;
  return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM');
}

function normalizeMonthValue_(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'Asia/Seoul', 'yyyy-MM');
  }
  return String(val || '').trim();
}

function normalizeDateValue_(val) {
  if (val instanceof Date) {
    return Utilities.formatDate(val, 'Asia/Seoul', 'yyyy-MM-dd');
  }
  return String(val || '').trim();
}

function readAllMonths_(ss) {
  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.MONTHS);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const rows = sheet.getRange(2, 1, lastRow - 1, SHEET_HEADERS.Months.length).getValues();
  return rows
    .filter(function (r) { return String(r[0] || '').trim() !== ''; })
    .map(function (r, idx) {
      return {
        rowNumber: idx + 2,
        month: normalizeMonthValue_(r[0]),
        salary: Number(r[1] || 0),
        memo: String(r[2] || ''),
        updatedAt: String(r[3] || ''),
        updatedBy: String(r[4] || '')
      };
    });
}

function readMonthSalaryCached_(ss, month) {
  const cache = CacheService.getScriptCache();
  const key = APP_CONFIG.CACHE_KEYS.SALARY_PREFIX + month;
  const cached = cache.get(key);
  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (e) {
      // fallback
    }
  }
  const months = readAllMonths_(ss);
  const found = months.find(function (m) { return m.month === month; });
  const info = {
    salary: found ? Math.max(0, Number(found.salary || 0)) : 0,
    salaryMemo: found ? found.memo : ''
  };
  cache.put(key, JSON.stringify(info), 3600);
  return info;
}

function normalizeExpenseGroup_(val) {
  const v = String(val || '').trim().toLowerCase();
  if (v === 'fixed' || v === 'other') return v;
  return '';
}

function normalizeEssentiality_(val) {
  const v = String(val || '').trim().toLowerCase();
  if (v === 'essential' || v === 'optional') return v;
  return '';
}

function normalizeColor_(val) {
  const v = String(val || '').trim();
  if (/^#[0-9a-fA-F]{6}$/.test(v)) return v.toUpperCase();
  return '';
}

function inferFixedByName_(name) {
  return /(고정|주거|월세|대출|관리비|공과금|통신|보험|구독|정기)/.test(String(name || ''));
}

function readAllItems_(ss) {
  const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const colCount = Math.max(1, Math.min(sheet.getLastColumn(), SHEET_HEADERS.Items.length));
  const rows = sheet.getRange(2, 1, lastRow - 1, colCount).getValues();
  return rows
    .filter(function (r) { return String(r[0] || '').trim() !== ''; })
    .map(function (r, idx) {
      return {
        rowNumber: idx + 2,
        id: String(r[0]).trim(),
        month: normalizeMonthValue_(r[1]),
        parentId: String(r[2] || '').trim(),
        name: String(r[3] || '').trim(),
        type: String(r[4] || 'expense').trim() === 'group' ? 'group' : 'expense',
        amount: Math.max(0, Number(r[5] || 0)),
        computedAmount: Math.max(0, Number(r[6] || 0)),
        date: normalizeDateValue_(r[7]),
        memo: String(r[8] || ''),
        sortOrder: Number(r[9] || 0),
        updatedAt: String(r[10] || ''),
        updatedBy: String(r[11] || ''),
        expenseGroup: normalizeExpenseGroup_(r[12]),
        essentiality: normalizeEssentiality_(r[13]),
        paymentMethod: String(r[14] || '').trim().slice(0, 40),
        color: normalizeColor_(r[15])
      };
    });
}

function resolveEffectiveClassification_(byId, item) {
  let explicitGroup = '';
  let explicitEssentiality = '';
  let nameSuggestsFixed = false;
  let curr = item;
  let guard = 0;

  while (curr && guard < 50) {
    if (!explicitGroup && curr.expenseGroup) {
      explicitGroup = curr.expenseGroup;
    }
    if (!explicitEssentiality && curr.essentiality) {
      explicitEssentiality = curr.essentiality;
    }
    if (!explicitGroup && inferFixedByName_(curr.name)) {
      nameSuggestsFixed = true;
    }
    const nextParentId = curr.parentId && curr.parentId !== curr.id ? curr.parentId : '';
    curr = nextParentId ? byId[nextParentId] : null;
    guard++;
  }

  const effectiveExpenseGroup = explicitGroup || (nameSuggestsFixed ? 'fixed' : 'other');
  const effectiveEssentiality = explicitEssentiality || (effectiveExpenseGroup === 'fixed' ? 'essential' : 'optional');
  return {
    effectiveExpenseGroup: effectiveExpenseGroup,
    effectiveEssentiality: effectiveEssentiality
  };
}

function computeTreeTotals_(monthItems) {
  const byId = {};
  const childrenMap = {};

  monthItems.forEach(function (item) {
    byId[item.id] = item;
    childrenMap[item.id] = [];
  });

  monthItems.forEach(function (item) {
    if (item.parentId && byId[item.parentId] && item.parentId !== item.id) {
      childrenMap[item.parentId].push(item.id);
    }
  });

  const computedMap = {};
  const descendantCountMap = {};
  const visiting = {};

  function calc(id) {
    if (computedMap[id] !== undefined) return computedMap[id];
    if (visiting[id]) return 0;
    visiting[id] = true;

    const item = byId[id];
    const children = childrenMap[id] || [];
    let total = 0;
    let descCount = 0;

    if (children.length > 0) {
      children.forEach(function (cid) {
        total += calc(cid);
        descCount += 1 + (descendantCountMap[cid] || 0);
      });
    } else if (item.type === 'group') {
      total = 0;
    } else {
      total = Math.max(0, Number(item.amount || 0));
    }

    delete visiting[id];
    computedMap[id] = total;
    descendantCountMap[id] = descCount;
    return total;
  }

  monthItems.forEach(function (item) {
    calc(item.id);
  });

  let totalExpense = 0;
  let fixedExpense = 0;
  let otherExpense = 0;
  let essentialExpense = 0;
  let optionalExpense = 0;

  monthItems.forEach(function (item) {
    const isRoot = !item.parentId || !byId[item.parentId] || item.parentId === item.id;
    const hasChildren = (childrenMap[item.id] || []).length > 0;
    const eff = resolveEffectiveClassification_(byId, item);

    item.computedAmount = computedMap[item.id] || 0;
    item.descendantCount = descendantCountMap[item.id] || 0;
    item.hasChildren = hasChildren;
    item.effectiveExpenseGroup = eff.effectiveExpenseGroup;
    item.effectiveEssentiality = eff.effectiveEssentiality;

    if (isRoot) {
      totalExpense += item.computedAmount;
    }

    // 말단 지출 항목만 집계하여 부모-자식 중복 합산 원천 차단
    if (!hasChildren && item.type !== 'group') {
      const leafAmt = Math.max(0, Number(item.amount || 0));
      if (eff.effectiveExpenseGroup === 'fixed') {
        fixedExpense += leafAmt;
      } else {
        otherExpense += leafAmt;
      }
      if (eff.effectiveEssentiality === 'essential') {
        essentialExpense += leafAmt;
      } else {
        optionalExpense += leafAmt;
      }
    }
  });

  return {
    items: monthItems,
    totalExpense: totalExpense,
    fixedExpense: fixedExpense,
    otherExpense: otherExpense,
    essentialExpense: essentialExpense,
    optionalExpense: optionalExpense,
    computedMap: computedMap
  };
}

/**
 * 이미 메모리에 있는 monthItems 기준으로 시트 computedAmount 열을 재조회 없이 일괄 갱신
 */
function persistComputedTotalsInMemory_(sheet, monthItems, prevComputedById) {
  const computed = computeTreeTotals_(monthItems);
  const changedItems = monthItems.filter(function (item) {
    return item.rowNumber >= 2 && Number(prevComputedById[item.id]) !== Number(item.computedAmount);
  });

  if (changedItems.length === 0) return computed;

  // 변경된 항목이 소수(<=3개)면 개별 셀 쓰기, 많으면 열 일괄 쓰기
  if (changedItems.length <= 3) {
    changedItems.forEach(function (item) {
      sheet.getRange(item.rowNumber, 7).setValue(item.computedAmount);
    });
  } else {
    const lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      const colRange = sheet.getRange(2, 7, lastRow - 1, 1);
      const colValues = colRange.getValues();
      changedItems.forEach(function (item) {
        const idx = item.rowNumber - 2;
        if (idx >= 0 && idx < colValues.length) {
          colValues[idx][0] = item.computedAmount;
        }
      });
      colRange.setValues(colValues);
    }
  }

  return computed;
}

function serializeItems_(items) {
  return items
    .slice()
    .sort(function (a, b) {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      return String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
    })
    .map(function (item) {
      return {
        id: item.id,
        month: item.month,
        parentId: item.parentId,
        name: item.name,
        type: item.type,
        amount: item.amount,
        computedAmount: item.computedAmount,
        descendantCount: item.descendantCount,
        hasChildren: item.hasChildren,
        date: item.date,
        memo: item.memo,
        sortOrder: item.sortOrder,
        updatedAt: item.updatedAt,
        updatedBy: item.updatedBy,
        expenseGroup: item.expenseGroup || '',
        essentiality: item.essentiality || '',
        paymentMethod: item.paymentMethod || '',
        color: item.color || '',
        effectiveExpenseGroup: item.effectiveExpenseGroup || 'other',
        effectiveEssentiality: item.effectiveEssentiality || 'optional'
      };
    });
}

function buildSummary_(salary, computedOrTotal) {
  const s = Math.max(0, Number(salary || 0));
  const isObj = computedOrTotal && typeof computedOrTotal === 'object';
  const e = Math.max(0, Number(isObj ? computedOrTotal.totalExpense : computedOrTotal) || 0);
  const fixed = Math.max(0, Number(isObj ? computedOrTotal.fixedExpense : 0) || 0);
  const other = Math.max(0, Number(isObj ? computedOrTotal.otherExpense : e) || 0);
  const essential = Math.max(0, Number(isObj ? computedOrTotal.essentialExpense : 0) || 0);
  const optional = Math.max(0, Number(isObj ? computedOrTotal.optionalExpense : e) || 0);
  return {
    salary: s,
    totalExpense: e,
    fixedExpense: fixed,
    otherExpense: other,
    essentialExpense: essential,
    optionalExpense: optional,
    balance: s - e,
    expenseRate: s > 0 ? Math.round((e / s) * 1000) / 10 : (e > 0 ? 100 : 0)
  };
}

function buildBudgetState_(month, user) {
  const ss = ensureSpreadsheet_(user);
  const targetMonth = sanitizeMonth_(month);

  const months = readAllMonths_(ss);
  const currentMonthRow = months.find(function (m) { return m.month === targetMonth; });
  const salary = currentMonthRow ? Math.max(0, Number(currentMonthRow.salary || 0)) : 0;
  const salaryMemo = currentMonthRow ? currentMonthRow.memo : '';

  CacheService.getScriptCache().put(
    APP_CONFIG.CACHE_KEYS.SALARY_PREFIX + targetMonth,
    JSON.stringify({ salary: salary, salaryMemo: salaryMemo }),
    3600
  );

  const allItems = readAllItems_(ss);
  const monthItems = allItems.filter(function (item) { return item.month === targetMonth; });
  const computed = computeTreeTotals_(monthItems);

  const monthSet = {};
  monthSet[targetMonth] = true;
  months.forEach(function (m) { if (m.month) monthSet[m.month] = true; });
  allItems.forEach(function (i) { if (i.month) monthSet[i.month] = true; });
  const availableMonths = Object.keys(monthSet).sort().reverse();

  const sync = readSyncMeta_(ss);
  const activities = readRecentActivities_(ss, 25);

  return {
    month: targetMonth,
    availableMonths: availableMonths,
    salary: salary,
    salaryMemo: salaryMemo,
    salaryUpdatedAt: currentMonthRow ? currentMonthRow.updatedAt : '',
    items: serializeItems_(computed.items),
    summary: buildSummary_(salary, computed),
    sync: sync,
    activities: activities,
    user: user,
    isAdmin: user && user.role === 'admin',
    spreadsheetUrl: ss.getUrl()
  };
}

/* ============================================================================
 * 클라이언트 호출 API (모든 함수에서 requireAuthorized_ / requireAdmin_ 검증)
 * ========================================================================== */

function getBudgetState(month) {
  const user = requireAuthorized_();
  return {
    ok: true,
    state: buildBudgetState_(month, user)
  };
}

function checkSync(month, clientRevision) {
  const user = requireAuthorized_();
  const cache = CacheService.getScriptCache();
  let serverRev = Number(cache.get(APP_CONFIG.CACHE_KEYS.REVISION) || '0');

  if (!serverRev) {
    const ss = ensureSpreadsheet_(user);
    serverRev = readSyncMeta_(ss).revision;
  }

  if (serverRev <= Number(clientRevision || 0)) {
    return {
      ok: true,
      upToDate: true,
      revision: serverRev
    };
  }

  return {
    ok: true,
    upToDate: false,
    revision: serverRev,
    state: buildBudgetState_(month, user)
  };
}

/**
 * 급여 저장 - Items/ActivityLog 재조회 없이 경량 응답 반환
 */
function saveSalary(month, salary, memo) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);
  const numSalary = Number(salary);
  if (!isFinite(numSalary) || numSalary < 0) {
    throw new Error('급여는 0 이상의 숫자로 입력해 주세요.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.MONTHS);
    const months = readAllMonths_(ss);
    const existing = months.find(function (m) { return m.month === targetMonth; });
    const now = new Date().toISOString();
    const actor = user.name || user.email;
    const roundedSalary = Math.round(numSalary);
    const cleanMemo = String(memo || '').trim().slice(0, 200);

    if (existing) {
      sheet.getRange(existing.rowNumber, 1, 1, 5).setValues([[
        targetMonth, roundedSalary, cleanMemo, now, actor
      ]]);
    } else {
      sheet.appendRow([targetMonth, roundedSalary, cleanMemo, now, actor]);
    }

    CacheService.getScriptCache().put(
      APP_CONFIG.CACHE_KEYS.SALARY_PREFIX + targetMonth,
      JSON.stringify({ salary: roundedSalary, salaryMemo: cleanMemo }),
      3600
    );

    const formatted = roundedSalary.toLocaleString('ko-KR') + '원';
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, '급여 수정', actor + '님이 ' + targetMonth + ' 급여를 ' + formatted + '으로 설정했습니다.');

    return {
      ok: true,
      month: targetMonth,
      salary: roundedSalary,
      salaryMemo: cleanMemo,
      salaryUpdatedAt: now,
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 항목 등록/수정 - 메모리 합산 + 경량 응답 반환으로 중복 시트 읽기 제거
 */
function saveItem(payload) {
  const user = requireAuthorized_();
  if (!payload || typeof payload !== 'object') {
    throw new Error('잘못된 요청입니다.');
  }

  const targetMonth = sanitizeMonth_(payload.month);
  const name = String(payload.name || '').trim();
  if (!name) throw new Error('항목명을 입력해 주세요.');
  if (name.length > 80) throw new Error('항목명은 80자 이내로 입력해 주세요.');

  const type = payload.type === 'group' ? 'group' : 'expense';
  const amount = type === 'group' ? 0 : Math.round(Number(payload.amount || 0));
  if (!isFinite(amount) || amount < 0) {
    throw new Error('금액은 0 이상의 숫자로 입력해 주세요.');
  }

  const parentId = String(payload.parentId || '').trim();
  const date = String(payload.date || '').trim();
  const memo = String(payload.memo || '').trim().slice(0, 200);
  const expenseGroup = normalizeExpenseGroup_(payload.expenseGroup);
  const essentiality = normalizeEssentiality_(payload.essentiality);
  const paymentMethod = type === 'group' ? '' : String(payload.paymentMethod || '').trim().slice(0, 40);
  const color = normalizeColor_(payload.color);
  const itemId = String(payload.id || '').trim();

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const monthItems = allItems.filter(function (i) { return i.month === targetMonth; });
    const byId = {};
    const prevComputedById = {};
    monthItems.forEach(function (i) {
      byId[i.id] = i;
      prevComputedById[i.id] = i.computedAmount;
    });

    if (parentId) {
      if (!byId[parentId]) {
        throw new Error('선택한 상위 항목을 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.');
      }
      if (itemId && isDescendantOrSelf_(byId, parentId, itemId)) {
        throw new Error('자기 자신이나 하위 항목을 상위 항목으로 지정할 수 없습니다.');
      }
    }

    const now = new Date().toISOString();
    const actor = user.name || user.email;
    let savedId = itemId;
    let promotedNotice = '';
    let nextAppendRowNum = sheet.getLastRow() + 1;
    const rowsToAppend = [];

    // 부모가 기존에 일반 지출 항목이었다면 상위 분류로 자동 승격
    if (parentId && byId[parentId].type === 'expense') {
      const parentItem = byId[parentId];
      const prevParentAmount = Number(parentItem.amount || 0);
      sheet.getRange(parentItem.rowNumber, 5, 1, 2).setValues([['group', 0]]);
      sheet.getRange(parentItem.rowNumber, 11, 1, 2).setValues([[now, actor]]);
      parentItem.type = 'group';
      parentItem.amount = 0;
      parentItem.updatedAt = now;
      parentItem.updatedBy = actor;

      if (prevParentAmount > 0) {
        const carryId = 'item_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
        const carryRowNum = nextAppendRowNum++;
        rowsToAppend.push([
          carryId,
          targetMonth,
          parentId,
          parentItem.name + ' (기존 금액)',
          'expense',
          prevParentAmount,
          prevParentAmount,
          parentItem.date || '',
          parentItem.memo || '상위 분류 전환으로 자동 이동됨',
          0,
          now,
          actor,
          parentItem.expenseGroup || '',
          parentItem.essentiality || '',
          parentItem.paymentMethod || '',
          ''
        ]);
        const carryObj = {
          rowNumber: carryRowNum,
          id: carryId,
          month: targetMonth,
          parentId: parentId,
          name: parentItem.name + ' (기존 금액)',
          type: 'expense',
          amount: prevParentAmount,
          computedAmount: prevParentAmount,
          date: parentItem.date || '',
          memo: parentItem.memo || '상위 분류 전환으로 자동 이동됨',
          sortOrder: 0,
          updatedAt: now,
          updatedBy: actor,
          expenseGroup: parentItem.expenseGroup || '',
          essentiality: parentItem.essentiality || '',
          paymentMethod: parentItem.paymentMethod || '',
          color: ''
        };
        monthItems.push(carryObj);
        prevComputedById[carryId] = prevParentAmount;
        promotedNotice = ' (상위 항목 기존 금액 자동 보존됨)';
      }
    }

    let actionType = '항목 등록';
    let actionDetail = '';

    if (itemId) {
      const existing = byId[itemId];
      if (!existing) {
        return {
          ok: false,
          conflict: true,
          conflictType: 'DELETED',
          message: '다른 사용자가 이 항목을 이미 삭제했습니다.',
          state: buildBudgetState_(targetMonth, user)
        };
      }

      if (payload.expectedUpdatedAt && !payload.forceOverwrite && existing.updatedAt && existing.updatedAt !== payload.expectedUpdatedAt) {
        return {
          ok: false,
          conflict: true,
          conflictType: 'MODIFIED',
          message: (existing.updatedBy || '다른 사용자') + '님이 방금 이 항목을 수정했습니다.',
          latestItem: existing,
          state: buildBudgetState_(targetMonth, user)
        };
      }

      const hasChildren = monthItems.some(function (i) { return i.parentId === itemId; });
      const finalType = hasChildren ? 'group' : type;
      const finalAmount = finalType === 'group' ? 0 : amount;
      const finalPaymentMethod = finalType === 'group' ? '' : paymentMethod;
      const sortOrder = payload.sortOrder !== undefined ? Number(payload.sortOrder) : existing.sortOrder;

      const finalColor = payload.color !== undefined ? color : (existing.color || '');

      sheet.getRange(existing.rowNumber, 1, 1, SHEET_HEADERS.Items.length).setValues([[
        existing.id,
        targetMonth,
        parentId,
        name,
        finalType,
        finalAmount,
        finalAmount,
        date,
        memo,
        sortOrder,
        now,
        actor,
        expenseGroup,
        essentiality,
        finalPaymentMethod,
        finalColor
      ]]);

      existing.parentId = parentId;
      existing.name = name;
      existing.type = finalType;
      existing.amount = finalAmount;
      existing.date = date;
      existing.memo = memo;
      existing.sortOrder = sortOrder;
      existing.updatedAt = now;
      existing.updatedBy = actor;
      existing.expenseGroup = expenseGroup;
      existing.essentiality = essentiality;
      existing.paymentMethod = finalPaymentMethod;
      existing.color = finalColor;
      prevComputedById[existing.id] = finalAmount;

      actionType = '항목 수정';
      actionDetail = actor + "님이 '" + name + "' 항목을 수정했습니다." + promotedNotice;
    } else {
      savedId = 'item_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
      const siblings = monthItems.filter(function (i) { return i.parentId === parentId; });
      const maxSort = siblings.reduce(function (acc, cur) { return Math.max(acc, Number(cur.sortOrder || 0)); }, 0);
      const newRowNum = nextAppendRowNum++;

      rowsToAppend.push([
        savedId,
        targetMonth,
        parentId,
        name,
        type,
        amount,
        amount,
        date,
        memo,
        maxSort + 10,
        now,
        actor,
        expenseGroup,
        essentiality,
        paymentMethod,
        color
      ]);

      monthItems.push({
        rowNumber: newRowNum,
        id: savedId,
        month: targetMonth,
        parentId: parentId,
        name: name,
        type: type,
        amount: amount,
        computedAmount: amount,
        date: date,
        memo: memo,
        sortOrder: maxSort + 10,
        updatedAt: now,
        updatedBy: actor,
        expenseGroup: expenseGroup,
        essentiality: essentiality,
        paymentMethod: paymentMethod,
        color: color
      });
      prevComputedById[savedId] = amount;

      actionType = '항목 등록';
      actionDetail = actor + "님이 '" + name + "' 항목을 추가했습니다." + promotedNotice;
    }

    if (rowsToAppend.length > 0) {
      sheet.getRange(sheet.getLastRow() + 1, 1, rowsToAppend.length, SHEET_HEADERS.Items.length).setValues(rowsToAppend);
    }

    const computed = persistComputedTotalsInMemory_(sheet, monthItems, prevComputedById);
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, actionType, actionDetail);
    const salaryInfo = readMonthSalaryCached_(ss, targetMonth);

    return {
      ok: true,
      month: targetMonth,
      savedId: savedId,
      items: serializeItems_(computed.items),
      summary: buildSummary_(salaryInfo.salary, computed),
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 항목/카테고리의 그래프 색상만 경량 저장
 */
function saveItemColor(month, itemId, color) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);
  const id = String(itemId || '').trim();
  if (!id) throw new Error('항목 ID가 없습니다.');
  const cleanColor = normalizeColor_(color);

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const target = allItems.find(function (i) { return i.month === targetMonth && i.id === id; });
    if (!target) {
      throw new Error('항목을 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.');
    }

    const now = new Date().toISOString();
    const actor = user.name || user.email;
    sheet.getRange(target.rowNumber, 11, 1, 2).setValues([[now, actor]]);
    sheet.getRange(target.rowNumber, 16).setValue(cleanColor);

    const detail = cleanColor
      ? (actor + "님이 '" + target.name + "' 그래프 색상을 변경했습니다.")
      : (actor + "님이 '" + target.name + "' 그래프 색상을 기본값으로 초기화했습니다.");
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, '색상 변경', detail);

    return {
      ok: true,
      month: targetMonth,
      id: id,
      color: cleanColor,
      updatedAt: now,
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

function isDescendantOrSelf_(byId, candidateParentId, targetId) {
  let curr = candidateParentId;
  let guard = 0;
  while (curr && guard < 100) {
    if (curr === targetId) return true;
    const node = byId[curr];
    curr = node ? node.parentId : '';
    guard++;
  }
  return false;
}

/**
 * 항목 삭제 (하위 포함) - 삭제 후 행 번호 메모리 보정으로 시트 재조회 생략
 */
function deleteItem(month, itemId) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);
  const id = String(itemId || '').trim();
  if (!id) throw new Error('삭제할 항목 ID가 없습니다.');

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const monthItems = allItems.filter(function (i) { return i.month === targetMonth; });

    const target = monthItems.find(function (i) { return i.id === id; });
    if (!target) {
      const salaryInfo = readMonthSalaryCached_(ss, targetMonth);
      const computedEmpty = computeTreeTotals_(monthItems);
      return {
        ok: true,
        month: targetMonth,
        deletedCount: 0,
        items: serializeItems_(computedEmpty.items),
        summary: buildSummary_(salaryInfo.salary, computedEmpty),
        sync: readSyncMeta_(ss)
      };
    }

    const toDeleteIds = {};
    toDeleteIds[id] = true;
    let added = true;
    while (added) {
      added = false;
      monthItems.forEach(function (item) {
        if (!toDeleteIds[item.id] && item.parentId && toDeleteIds[item.parentId]) {
          toDeleteIds[item.id] = true;
          added = true;
        }
      });
    }

    const rowsToDelete = monthItems
      .filter(function (i) { return toDeleteIds[i.id]; })
      .map(function (i) { return i.rowNumber; })
      .sort(function (a, b) { return b - a; });

    rowsToDelete.forEach(function (rowNum) {
      sheet.deleteRow(rowNum);
    });

    // 남은 항목들의 행 번호를 메모리에서 보정하여 시트 재조회 생략
    const remaining = monthItems.filter(function (i) { return !toDeleteIds[i.id]; });
    const prevComputedById = {};
    remaining.forEach(function (item) {
      prevComputedById[item.id] = item.computedAmount;
      let shifted = 0;
      rowsToDelete.forEach(function (delRow) {
        if (delRow < item.rowNumber) shifted++;
      });
      item.rowNumber -= shifted;
    });

    const computed = persistComputedTotalsInMemory_(sheet, remaining, prevComputedById);
    const actor = user.name || user.email;
    const extra = rowsToDelete.length > 1 ? ' (하위 ' + (rowsToDelete.length - 1) + '개 포함)' : '';
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, '항목 삭제', actor + "님이 '" + target.name + "' 항목을 삭제했습니다." + extra);
    const salaryInfo = readMonthSalaryCached_(ss, targetMonth);

    return {
      ok: true,
      month: targetMonth,
      deletedCount: rowsToDelete.length,
      items: serializeItems_(computed.items),
      summary: buildSummary_(salaryInfo.salary, computed),
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

function persistSortOrdersBatch_(sheet, siblings) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1 || siblings.length === 0) return;
  const colRange = sheet.getRange(2, 10, lastRow - 1, 1);
  const colValues = colRange.getValues();
  let changed = false;

  siblings.forEach(function (item, i) {
    const idx = item.rowNumber - 2;
    const newOrder = (i + 1) * 10;
    if (idx >= 0 && idx < colValues.length && Number(colValues[idx][0]) !== newOrder) {
      colValues[idx][0] = newOrder;
      changed = true;
    }
  });

  if (changed) {
    colRange.setValues(colValues);
  }
}

function reorderItem(month, itemId, direction) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);
  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const monthItems = allItems.filter(function (i) { return i.month === targetMonth; });
    const target = monthItems.find(function (i) { return i.id === itemId; });
    if (!target) return { ok: true, state: buildBudgetState_(targetMonth, user) };

    const siblings = monthItems
      .filter(function (i) { return i.parentId === target.parentId; })
      .sort(function (a, b) {
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
        return a.updatedAt.localeCompare(b.updatedAt);
      });

    const idx = siblings.findIndex(function (i) { return i.id === itemId; });
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= siblings.length) {
      return { ok: true, state: buildBudgetState_(targetMonth, user) };
    }

    const temp = siblings[idx];
    siblings[idx] = siblings[swapIdx];
    siblings[swapIdx] = temp;

    persistSortOrdersBatch_(sheet, siblings);

    const actor = user.name || user.email;
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, '순서 변경', actor + "님이 '" + target.name + "' 순서를 변경했습니다.");

    return {
      ok: true,
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 같은 계층(최상위 또는 동일 부모 하위)의 항목 순서를 일괄 저장 (경량 응답)
 */
function saveSiblingOrder(month, parentId, orderedIds, movedName) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);
  const targetParentId = String(parentId || '').trim();
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
    throw new Error('변경할 순서 정보가 올바르지 않습니다.');
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const monthItems = allItems.filter(function (i) { return i.month === targetMonth; });

    const byId = {};
    monthItems.forEach(function (i) { byId[i.id] = i; });

    const siblings = monthItems.filter(function (item) {
      const normalizedParent = (item.parentId && byId[item.parentId] && item.parentId !== item.id) ? item.parentId : '';
      return normalizedParent === targetParentId;
    });

    if (siblings.length <= 1) {
      return { ok: true, sync: readSyncMeta_(ss) };
    }

    const siblingById = {};
    siblings.forEach(function (s) { siblingById[s.id] = s; });

    const reordered = [];
    const seen = {};
    orderedIds.forEach(function (id) {
      const cleanId = String(id || '').trim();
      if (siblingById[cleanId] && !seen[cleanId]) {
        reordered.push(siblingById[cleanId]);
        seen[cleanId] = true;
      }
    });

    siblings
      .filter(function (s) { return !seen[s.id]; })
      .sort(function (a, b) {
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
        return a.updatedAt.localeCompare(b.updatedAt);
      })
      .forEach(function (s) { reordered.push(s); });

    persistSortOrdersBatch_(sheet, reordered);

    const actor = user.name || user.email;
    const label = movedName ? ("'" + String(movedName).trim() + "' ") : '';
    const metaResult = bumpSyncMeta_(ss, user, targetMonth, '순서 변경', actor + '님이 ' + label + '항목 순서를 변경했습니다.');

    return {
      ok: true,
      month: targetMonth,
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

function copyMonthStructure(sourceMonth, targetMonth, includeAmounts) {
  const user = requireAuthorized_();
  const src = sanitizeMonth_(sourceMonth);
  const dst = sanitizeMonth_(targetMonth);
  if (src === dst) throw new Error('원본 월과 대상 월이 같습니다.');

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const allItems = readAllItems_(ss);
    const srcItems = allItems.filter(function (i) { return i.month === src; });

    if (srcItems.length === 0) {
      throw new Error(src + ' 월에 복사할 항목이 없습니다.');
    }

    const idMap = {};
    srcItems.forEach(function (item) {
      idMap[item.id] = 'item_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    });

    const now = new Date().toISOString();
    const actor = user.name || user.email;
    let nextRow = sheet.getLastRow() + 1;
    const dstItems = allItems.filter(function (i) { return i.month === dst; });
    const prevComputedById = {};
    dstItems.forEach(function (i) { prevComputedById[i.id] = i.computedAmount; });

    const rowsToAppend = srcItems.map(function (item) {
      const amt = includeAmounts && item.type !== 'group' ? item.amount : 0;
      const newId = idMap[item.id];
      const newParentId = item.parentId && idMap[item.parentId] ? idMap[item.parentId] : '';
      dstItems.push({
        rowNumber: nextRow++,
        id: newId,
        month: dst,
        parentId: newParentId,
        name: item.name,
        type: item.type,
        amount: amt,
        computedAmount: amt,
        date: '',
        memo: item.memo || '',
        sortOrder: item.sortOrder,
        updatedAt: now,
        updatedBy: actor,
        expenseGroup: item.expenseGroup || '',
        essentiality: item.essentiality || '',
        paymentMethod: item.paymentMethod || '',
        color: item.color || ''
      });
      prevComputedById[newId] = amt;
      return [newId, dst, newParentId, item.name, item.type, amt, amt, '', item.memo || '', item.sortOrder, now, actor, item.expenseGroup || '', item.essentiality || '', item.paymentMethod || '', item.color || ''];
    });

    sheet.getRange(sheet.getLastRow() + 1, 1, rowsToAppend.length, SHEET_HEADERS.Items.length).setValues(rowsToAppend);
    const computed = persistComputedTotalsInMemory_(sheet, dstItems, prevComputedById);
    const metaResult = bumpSyncMeta_(ss, user, dst, '월 구조 복사', actor + '님이 ' + src + ' 항목 ' + rowsToAppend.length + '개를 ' + dst + '로 복사했습니다.');
    const salaryInfo = readMonthSalaryCached_(ss, dst);

    return {
      ok: true,
      month: dst,
      copiedCount: rowsToAppend.length,
      items: serializeItems_(computed.items),
      summary: buildSummary_(salaryInfo.salary, computed),
      sync: metaResult.sync,
      activity: metaResult.activity
    };
  } finally {
    lock.releaseLock();
  }
}

function loadSampleTemplate(month) {
  const user = requireAuthorized_();
  const targetMonth = sanitizeMonth_(month);

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const ss = ensureSpreadsheet_(user);
    const sheet = ss.getSheetByName(APP_CONFIG.SHEETS.ITEMS);
    const now = new Date().toISOString();
    const actor = user.name || user.email;

    function uid() {
      return 'item_' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);
    }

    const fixedId = uid();
    const housingId = uid();
    const telecomId = uid();
    const variableId = uid();
    const foodId = uid();
    const diningId = uid();
    const savingId = uid();

    const templateRows = [
      [fixedId, targetMonth, '', '고정 지출', 'group', 0, 0, '', '매월 고정으로 나가는 비용', 10, now, actor, 'fixed', 'essential', '', '#1B64DA'],
      [housingId, targetMonth, fixedId, '주거비', 'group', 0, 0, '', '', 10, now, actor, 'fixed', 'essential', '', '#4F46E5'],
      [uid(), targetMonth, housingId, '월세 / 대출이자', 'expense', 750000, 750000, targetMonth + '-25', '', 10, now, actor, 'fixed', 'essential', '자동이체', ''],
      [uid(), targetMonth, housingId, '관리비 · 공과금', 'expense', 180000, 180000, targetMonth + '-28', '전기·수도·가스 포함', 20, now, actor, 'fixed', 'essential', '자동이체', ''],
      [telecomId, targetMonth, fixedId, '통신 · 구독', 'group', 0, 0, '', '', 20, now, actor, 'fixed', 'essential', '', '#0EA5E9'],
      [uid(), targetMonth, telecomId, '휴대폰 요금', 'expense', 95000, 95000, targetMonth + '-15', '2인 합산', 10, now, actor, 'fixed', 'essential', '신용카드', ''],
      [uid(), targetMonth, telecomId, '인터넷 · OTT', 'expense', 48000, 48000, targetMonth + '-20', '', 20, now, actor, 'fixed', 'optional', '신용카드', ''],

      [variableId, targetMonth, '', '변동 지출', 'group', 0, 0, '', '생활비 및 유동 지출', 20, now, actor, 'other', 'optional', '', '#0B875B'],
      [foodId, targetMonth, variableId, '식비', 'group', 0, 0, '', '', 10, now, actor, 'other', 'essential', '', '#D97706'],
      [uid(), targetMonth, foodId, '장보기 / 식재료', 'expense', 320000, 320000, targetMonth + '-12', '', 10, now, actor, 'other', 'essential', '체크카드', ''],
      [diningId, targetMonth, foodId, '외식 · 카페', 'group', 0, 0, '', '', 20, now, actor, 'other', 'optional', '', '#EC4899'],
      [uid(), targetMonth, diningId, '주말 외식', 'expense', 160000, 160000, targetMonth + '-18', '', 10, now, actor, 'other', 'optional', '신용카드', ''],
      [uid(), targetMonth, diningId, '커피 · 디저트', 'expense', 65000, 65000, targetMonth + '-22', '', 20, now, actor, 'other', 'optional', '간편결제', ''],
      [uid(), targetMonth, variableId, '교통 · 차량', 'expense', 140000, 140000, targetMonth + '-10', '주유 및 대중교통', 20, now, actor, 'other', 'essential', '신용카드', ''],

      [savingId, targetMonth, '', '저축 · 투자', 'group', 0, 0, '', '', 30, now, actor, 'fixed', 'essential', '', '#8B5CF6'],
      [uid(), targetMonth, savingId, '정기 적금', 'expense', 800000, 800000, targetMonth + '-26', '', 10, now, actor, 'fixed', 'essential', '자동이체', ''],
      [uid(), targetMonth, savingId, '비상금 저축', 'expense', 300000, 300000, targetMonth + '-27', '', 20, now, actor, 'fixed', 'essential', '계좌이체', '']
    ];

    const startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, templateRows.length, SHEET_HEADERS.Items.length).setValues(templateRows);

    const months = readAllMonths_(ss);
    const existingMonth = months.find(function (m) { return m.month === targetMonth; });
    if (!existingMonth) {
      ss.getSheetByName(APP_CONFIG.SHEETS.MONTHS).appendRow([
        targetMonth, 4500000, '기본 템플릿 예시 급여', now, actor
      ]);
      CacheService.getScriptCache().put(
        APP_CONFIG.CACHE_KEYS.SALARY_PREFIX + targetMonth,
        JSON.stringify({ salary: 4500000, salaryMemo: '기본 템플릿 예시 급여' }),
        3600
      );
    }

    const allItems = readAllItems_(ss);
    const monthItems = allItems.filter(function (i) { return i.month === targetMonth; });
    const prevComputedById = {};
    monthItems.forEach(function (i) { prevComputedById[i.id] = i.computedAmount; });
    persistComputedTotalsInMemory_(sheet, monthItems, prevComputedById);
    bumpSyncMeta_(ss, user, targetMonth, '템플릿 적용', actor + '님이 기본 가계부 템플릿을 불러왔습니다.');

    return {
      ok: true,
      state: buildBudgetState_(targetMonth, user)
    };
  } finally {
    lock.releaseLock();
  }
}

/* ============================================================================
 * 관리자 전용: Script Properties 허용 사용자 관리 API
 * ========================================================================== */

function getAllowedUsers() {
  const admin = requireAdmin_();
  const ss = ensureSpreadsheet_(admin);
  const users = readAllowedUsersFromProps_(admin.email);
  return {
    ok: true,
    users: users,
    spreadsheetUrl: ss.getUrl(),
    spreadsheetId: ss.getId()
  };
}

function saveAllowedUser(userPayload) {
  const admin = requireAdmin_();
  const email = normalizeEmail_(userPayload && userPayload.email);
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('올바른 이메일 주소를 입력해 주세요.');
  }

  const name = String(userPayload.name || '').trim() || email.split('@')[0];
  const role = userPayload.role === 'admin' ? 'admin' : 'editor';
  const active = userPayload.active !== false;

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const users = readAllowedUsersFromProps_(admin.email);
    const idx = users.findIndex(function (u) { return u.email === email; });
    const existing = idx >= 0 ? users[idx] : null;

    if (existing && existing.role === 'admin' && existing.active && (role !== 'admin' || !active)) {
      const otherActiveAdmins = users.filter(function (u) {
        return u.email !== email && u.role === 'admin' && u.active;
      });
      if (otherActiveAdmins.length === 0) {
        throw new Error('최소 1명의 활성 관리자가 필요합니다.');
      }
    }

    const now = new Date().toISOString();
    const record = {
      email: email,
      name: name,
      role: role,
      active: active,
      addedAt: existing && existing.addedAt ? existing.addedAt : now
    };

    if (idx >= 0) {
      users[idx] = record;
    } else {
      users.push(record);
    }

    const savedUsers = writeAllowedUsersToProps_(users);
    const ss = ensureSpreadsheet_(admin);
    bumpSyncMeta_(ss, admin, '', '권한 설정', (admin.name || admin.email) + '님이 허용 사용자(' + name + ') 정보를 저장했습니다.');

    return {
      ok: true,
      users: savedUsers,
      spreadsheetUrl: ss.getUrl(),
      spreadsheetId: ss.getId()
    };
  } finally {
    lock.releaseLock();
  }
}

function deleteAllowedUser(email) {
  const admin = requireAdmin_();
  const targetEmail = normalizeEmail_(email);
  if (!targetEmail) throw new Error('삭제할 이메일이 없습니다.');

  const lock = LockService.getScriptLock();
  lock.waitLock(APP_CONFIG.LOCK_TIMEOUT_MS);
  try {
    const users = readAllowedUsersFromProps_(admin.email);
    const existing = users.find(function (u) { return u.email === targetEmail; });
    const ss = ensureSpreadsheet_(admin);
    if (!existing) {
      return {
        ok: true,
        users: users,
        spreadsheetUrl: ss.getUrl(),
        spreadsheetId: ss.getId()
      };
    }

    if (targetEmail === admin.email) {
      throw new Error('현재 로그인한 본인 계정은 삭제할 수 없습니다.');
    }

    if (existing.role === 'admin' && existing.active) {
      const otherAdmins = users.filter(function (u) {
        return u.email !== targetEmail && u.role === 'admin' && u.active;
      });
      if (otherAdmins.length === 0) {
        throw new Error('최소 1명의 활성 관리자가 필요합니다.');
      }
    }

    const filtered = users.filter(function (u) { return u.email !== targetEmail; });
    const savedUsers = writeAllowedUsersToProps_(filtered);
    bumpSyncMeta_(ss, admin, '', '권한 삭제', (admin.name || admin.email) + '님이 허용 사용자(' + existing.name + ')를 제거했습니다.');

    return {
      ok: true,
      users: savedUsers,
      spreadsheetUrl: ss.getUrl(),
      spreadsheetId: ss.getId()
    };
  } finally {
    lock.releaseLock();
  }
}
