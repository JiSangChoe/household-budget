#!/usr/bin/env node
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

function readText(relPath) {
  const full = path.join(ROOT, relPath);
  assert(fs.existsSync(full), `필수 파일 누락: ${relPath}`);
  return fs.readFileSync(full, 'utf8');
}

console.log('=== [CI] 공동 가계부 빌드 및 무결성 검증 시작 ===');

// 1. 필수 파일 및 appsscript.json 매니페스트 검증
const manifestRaw = readText('appsscript.json');
const manifest = JSON.parse(manifestRaw);
assert.strictEqual(manifest.runtimeVersion, 'V8', 'runtimeVersion은 V8이어야 합니다.');
assert(manifest.webapp && manifest.webapp.executeAs === 'USER_ACCESSING', 'webapp.executeAs는 USER_ACCESSING을 유지해야 합니다.');
assert(Array.isArray(manifest.oauthScopes), 'oauthScopes 배열이 필요합니다.');
assert(manifest.oauthScopes.includes('https://www.googleapis.com/auth/spreadsheets'), 'spreadsheets 스코프가 누락되었습니다.');
assert(manifest.oauthScopes.includes('https://www.googleapis.com/auth/userinfo.email'), 'userinfo.email 스코프가 누락되었습니다.');
console.log('[PASS] 1. appsscript.json 매니페스트 및 권한 스코프 검증');

// 2. Code.js / Script.html 구문 검증
const codeSrc = readText('Code.js');
const indexHtml = readText('Index.html');
const stylesHtml = readText('Styles.html');
const scriptHtml = readText('Script.html');

new vm.Script(codeSrc, { filename: 'Code.js' });
const scriptMatch = scriptHtml.match(/^<script>([\s\S]*)<\/script>\s*$/i);
assert(scriptMatch, 'Script.html은 <script>...</script>로 감싸져 있어야 합니다.');
const scriptBody = scriptMatch[1];
new vm.Script(scriptBody, { filename: 'Script.html' });
console.log('[PASS] 2. Code.js 및 Script.html JavaScript 구문 검증');

// 3. Index.html <-> Script.html DOM ID 무결성 검증
const idBlockMatch = scriptBody.match(/const ids = \[([\s\S]*?)\];/);
assert(idBlockMatch, 'Script.html에서 cacheDom() ids 목록을 찾을 수 없습니다.');
const referencedIds = [...idBlockMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
const missingIds = referencedIds.filter(id => !indexHtml.includes(`id="${id}"`));
assert.strictEqual(missingIds.length, 0, 'Index.html에 누락된 DOM ID: ' + missingIds.join(', '));
console.log(`[PASS] 3. DOM ID 매핑 무결성 검증 (${referencedIds.length}개 일치)`);

// 4. Styles.html CSS 중괄호 및 디자인 토큰(CSS 변수) 검증
const styleMatch = stylesHtml.match(/^<style>([\s\S]*)<\/style>\s*$/i);
assert(styleMatch, 'Styles.html은 <style>...</style>로 감싸져 있어야 합니다.');
const cssBody = styleMatch[1];
const openBraces = (cssBody.match(/\{/g) || []).length;
const closeBraces = (cssBody.match(/\}/g) || []).length;
assert.strictEqual(openBraces, closeBraces, `CSS 중괄호 불일치: {=${openBraces}, }=${closeBraces}`);
const definedVars = new Set([...cssBody.matchAll(/(--[a-z0-9-]+)\s*:/gi)].map(m => m[1]));
const usedVars = new Set([...cssBody.matchAll(/var\((--[a-z0-9-]+)\)/gi)].map(m => m[1]));
const undefinedVars = [...usedVars].filter(v => !definedVars.has(v));
assert.strictEqual(undefinedVars.length, 0, '정의되지 않은 CSS 변수: ' + undefinedVars.join(', '));
console.log(`[PASS] 4. Styles.html CSS 구문 및 변수 검증 (${openBraces}개 블록, ${definedVars.size}개 토큰)`);

// 5. 인증 정보 및 개인정보 하드코딩 차단 검사
const trackedFiles = ['Code.js', 'Index.html', 'Styles.html', 'Script.html', 'appsscript.json'];
trackedFiles.forEach(file => {
  const txt = readText(file);
  assert(!/refresh_token\s*["']?\s*[:=]\s*["'][A-Za-z0-9_\-/]{10,}/i.test(txt), `${file}에 refresh_token으로 의심되는 값이 있습니다.`);
  assert(!/access_token\s*["']?\s*[:=]\s*["']ya29\./i.test(txt), `${file}에 Google access_token이 포함되어 있습니다.`);
  assert(!/OWNER_EMAIL\s*:\s*['"][^'"]+@[^'"]+['"]/.test(txt), `${file}에 개인 OWNER_EMAIL이 하드코딩되어 있습니다.`);
});
console.log('[PASS] 5. 인증 토큰 및 개인정보 하드코딩 차단 검증');

// 6. Code.js 핵심 비즈니스 로직 단위 테스트 (트리 합산, 중복 합산 방지, 스키마 무중단 확장, 충돌 감지, 권한 검증)
function createMockSheet(name, initialRows) {
  const data = initialRows.map(r => r.slice());
  let maxCols = Math.max(12, ...data.map(r => r.length));
  return {
    name,
    data,
    getLastRow() { return data.length; },
    getLastColumn() { return data.length ? Math.max(...data.map(r => r.length)) : 0; },
    getMaxColumns() { return maxCols; },
    insertColumnsAfter(_pos, count) { maxCols += count; },
    setFrozenRows() {},
    appendRow(row) { data.push(row.slice()); },
    deleteRow(rowNum) { data.splice(rowNum - 1, 1); },
    deleteRows(start, count) { data.splice(start - 1, count); },
    getRange(row, col, numRows = 1, numCols = 1) {
      const range = {
        getValues() {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const srcRow = data[row - 1 + r] || [];
            const line = [];
            for (let c = 0; c < numCols; c++) {
              line.push(srcRow[col - 1 + c] !== undefined ? srcRow[col - 1 + c] : '');
            }
            out.push(line);
          }
          return out;
        },
        setValues(vals) {
          for (let r = 0; r < vals.length; r++) {
            const idx = row - 1 + r;
            while (data.length <= idx) data.push([]);
            for (let c = 0; c < vals[r].length; c++) {
              data[idx][col - 1 + c] = vals[r][c];
            }
          }
          return range;
        },
        setValue(val) {
          const idx = row - 1;
          while (data.length <= idx) data.push([]);
          data[idx][col - 1] = val;
          return range;
        },
        setFontWeight() { return range; },
        setBackground() { return range; }
      };
      return range;
    }
  };
}

let activeEmail = 'admin@example.com';
let uuidSeq = 1;
const mockSheets = {
  Months: createMockSheet('Months', [
    ['month', 'salary', 'memo', 'updatedAt', 'updatedBy'],
    ['2026-12', 5000000, '테스트 급여', '2026-12-01T00:00:00.000Z', 'tester']
  ]),
  Items: createMockSheet('Items', [
    ['id', 'month', 'parentId', 'name', 'type', 'amount', 'computedAmount', 'date', 'memo', 'sortOrder', 'updatedAt', 'updatedBy'],
    ['g1', '2026-12', '', '고정 지출', 'group', 0, 1000000, '', '', 10, '2026-12-01T00:00:00.000Z', 'tester'],
    ['e1', '2026-12', 'g1', '월세', 'expense', 800000, 800000, '2026-12-25', '', 10, '2026-12-01T00:00:00.000Z', 'tester'],
    ['e2', '2026-12', 'g1', '관리비', 'expense', 200000, 200000, '2026-12-29', '', 20, '2026-12-01T00:00:00.000Z', 'tester'],
    ['g2', '2026-12', '', '생활비', 'group', 0, 350000, '', '', 20, '2026-12-01T00:00:00.000Z', 'tester'],
    ['e3', '2026-12', 'g2', '식비', 'expense', 350000, 350000, '2026-12-30', '', 10, '2026-12-01T00:00:00.000Z', 'tester']
  ]),
  SyncMeta: createMockSheet('SyncMeta', [
    ['key', 'value'],
    ['revision', '1'],
    ['lastUpdatedAt', '2026-12-01T00:00:00.000Z'],
    ['lastUpdatedBy', 'tester'],
    ['lastAction', 'init']
  ]),
  ActivityLog: createMockSheet('ActivityLog', [
    ['revision', 'timestamp', 'user', 'month', 'action', 'detail']
  ])
};

const mockProps = {
  SPREADSHEET_ID: 'mock-ss-id',
  ALLOWED_USERS_JSON: JSON.stringify([
    { email: 'admin@example.com', name: '관리자', role: 'admin', active: true, addedAt: '2026-01-01T00:00:00Z' }
  ])
};
const mockCache = {};

const sandbox = {
  console, Date, Math, Number, String, Boolean, Array, Object, JSON, Error, RegExp, isFinite,
  Session: { getActiveUser: () => ({ getEmail: () => activeEmail }) },
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: k => mockProps[k] || null,
      setProperty: (k, v) => { mockProps[k] = String(v); }
    })
  },
  CacheService: {
    getScriptCache: () => ({
      get: k => mockCache[k] || null,
      put: (k, v) => { mockCache[k] = String(v); },
      remove: k => { delete mockCache[k]; }
    })
  },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  Utilities: {
    getUuid: () => String(uuidSeq++).padStart(8, '0') + '-0000-4000-8000-000000000000',
    formatDate: (_d, _tz, fmt) => (fmt === 'yyyy-MM' ? '2026-12' : '2026-12-29')
  },
  SpreadsheetApp: {
    openById: () => ({
      getId: () => 'mock-ss-id',
      getUrl: () => 'https://docs.google.com/spreadsheets/d/mock',
      getName: () => '공동 가계부 데이터',
      getSheetByName: name => mockSheets[name] || null,
      getSheets: () => Object.values(mockSheets),
      insertSheet: name => { mockSheets[name] = createMockSheet(name, []); return mockSheets[name]; },
      deleteSheet: () => {}
    })
  }
};

vm.createContext(sandbox);
vm.runInContext(codeSrc, sandbox);

// 6-1. 기존 12열 데이터 보존 + 16열 무중단 확장 + 중복 합산 방지 검증
const s1 = sandbox.getBudgetState('2026-12');
assert.strictEqual(s1.ok, true);
assert.strictEqual(mockSheets.Items.data[0].length, 16);
assert.strictEqual(s1.state.summary.totalExpense, 1350000);
assert.strictEqual(s1.state.summary.fixedExpense + s1.state.summary.otherExpense, s1.state.summary.totalExpense);
assert.strictEqual(s1.state.summary.essentialExpense + s1.state.summary.optionalExpense, s1.state.summary.totalExpense);

// 6-2. 상위 승격 시 기존 금액 보존 및 중복 합산 방지 검증
const s2 = sandbox.saveItem({
  month: '2026-12',
  parentId: 'e3',
  name: '카페',
  type: 'expense',
  amount: 50000,
  date: '2026-12-31',
  expenseGroup: 'other',
  essentiality: 'optional',
  paymentMethod: '간편결제',
  color: '#10b981'
});
assert.strictEqual(s2.ok, true);
assert.strictEqual(s2.summary.totalExpense, 1400000);

// 6-3. 동시 편집 충돌 감지 검증
const conflict = sandbox.saveItem({
  id: s2.savedId,
  month: '2026-12',
  parentId: 'e3',
  name: '카페 수정',
  type: 'expense',
  amount: 60000,
  expectedUpdatedAt: '2020-01-01T00:00:00.000Z'
});
assert.strictEqual(conflict.ok, false);
assert.strictEqual(conflict.conflict, true);
assert.strictEqual(conflict.conflictType, 'MODIFIED');

// 6-4. 색상 저장 검증
const colorRes = sandbox.saveItemColor('2026-12', 'g1', '#4f46e5');
assert.strictEqual(colorRes.ok, true);
assert.strictEqual(colorRes.color, '#4F46E5');

// 6-5. 미허용 계정 접근 차단 검증
activeEmail = 'unauthorized@example.com';
assert.throws(() => sandbox.getBudgetState('2026-12'), /허용되지 않은 계정/);
activeEmail = 'admin@example.com';

console.log('[PASS] 6. Code.js 핵심 로직(합산·승격·충돌·색상·권한) 단위 테스트 통과');
console.log('=== [CI] 모든 검증을 성공적으로 통과했습니다 ===');
