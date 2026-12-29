# 공동 가계부 (Google Apps Script)

Google 스프레드시트와 Google Apps Script를 기반으로 동작하는 공동 편집형 금융 대시보드 웹앱입니다.

## 주요 기능

- **Bento 금융 대시보드**: 월간 총수입, 총지출, 고정/기타지출, 예상 잔액, 카테고리/주차별 막대 차트, 월간 예산 진행률, 카테고리별 도넛 차트(색상 커스텀 지원), 수입 대비 지출 반원 게이지, 결제 예정 일정
- **다단계 지출 트리**: 무제한 계층 구조, 상위 항목 자동 합산(중복 합산 방지), 필수/선택 구분, 결제일·결제수단·비고 관리, 검색 및 다중 필터
- **실시간 공동 편집**: 주기적 리비전 동기화, 동시 편집 충돌 감지, 열린 모달 입력 보호, 변경 이력 기록
- **반응형 & 테마**: 라이트/다크 모드, PC 접이식 사이드바, 모바일 하단 내비게이션 및 안전 영역 대응

---

## CI/CD 자동 빌드 및 배포 (GitHub Actions)

이 프로젝트는 [.github/workflows/deploy.yml](.github/workflows/deploy.yml)을 통해 `main` 브랜치에 `push`하거나 Actions 탭에서 수동 실행(`workflow_dispatch`)할 때 자동으로 빌드·테스트 및 운영 배포를 수행합니다.

### 파이프라인 동작 흐름

1. **Build & Test (`build-and-test`)**
   - `node scripts/ci-check.js` 실행
   - `appsscript.json` 매니페스트/권한 스코프 검증
   - `Code.js` 및 `Script.html` 구문 오류 검사
   - `Index.html` ↔ `Script.html` DOM ID 일치 검증
   - `Styles.html` CSS 중괄호 및 변수 정의 검증
   - 인증 토큰·개인정보 하드코딩 차단 검사
   - `Code.js` 핵심 로직(트리 합산, 중복 합산 방지, 상위 승격, 동시 편집 충돌, 색상 저장, 권한 차단) 단위 테스트
   - **실패 시 운영 배포 즉시 중단**
2. **Deploy (`deploy`)**
   - `concurrency` 잠금으로 동시 배포 방지
   - GitHub Secrets로 임시 인증 파일 생성 (로그 출력 금지, 완료 후 즉시 삭제)
   - `clasp push --force`로 Apps Script 소스 5개 업로드
   - 기존 `DEPLOYMENT_ID`에 `[Git커밋SHA] 커밋메시지` 설명으로 새 버전 배포 (**기존 웹앱 URL·스프레드시트 데이터·권한 유지**)
   - GitHub Actions Job Summary에 Git 커밋 ID ↔ Apps Script 배포 버전 기록

### GitHub Secrets 필수 설정

GitHub 저장소의 **Settings → Secrets and variables → Actions → New repository secret**에 아래 3개를 등록해야 합니다.

| Secret 이름 | 설명 | 로컬에서 값 복사 (PowerShell) |
|---|---|---|
| `CLASPRC_JSON` | `clasp login`으로 생성된 Google OAuth 인증 JSON 전체 | `Get-Content "$HOME\.clasprc.json" -Raw \| Set-Clipboard` |
| `CLASP_JSON` | 프로젝트 루트의 `.clasp.json` 파일 내용 전체 (`scriptId` 포함) | `Get-Content ".\.clasp.json" -Raw \| Set-Clipboard` |
| `DEPLOYMENT_ID` | 기존 운영 웹앱 URL을 유지하는 Deployment ID | `clasp deployments`로 확인한 고정 배포 ID |

> **주의**: `.clasp.json`과 `.clasprc.json`은 `.gitignore`에 등록되어 있으며, 절대 Git에 커밋하지 마세요.

### 일상적인 개발 및 배포 방법

```bash
# 1. 최신 코드 받기
git pull origin main

# 2. 코드 수정 후 로컬 CI 사전 검증
node scripts/ci-check.js

# 3. 커밋 및 main 브랜치 푸시 → GitHub Actions 자동 검증 & 운영 배포
git add .
git commit -m "feat: 변경 내용 요약"
git push origin main
```

수동 배포가 필요하면 GitHub 저장소의 **Actions → CI/CD Deploy to Google Apps Script → Run workflow**에서 선택적으로 배포 설명을 입력해 실행할 수 있습니다.

---

## 배포 실패 대응 방법

### 1) `Build & Test (CI)` 단계에서 실패한 경우
- 운영 배포는 자동으로 중단되었으므로 기존 서비스에는 영향이 없습니다.
- 실패한 Actions 로그를 확인하고 로컬에서 `node scripts/ci-check.js`를 실행해 오류를 수정한 뒤 다시 `push`합니다.

### 2) `clasp push` 또는 `clasp deploy`에서 인증 오류(`401`, `invalid_grant`, `Error retrieving access token`)가 발생한 경우
- Google OAuth 리프레시 토큰이 만료되거나 비밀번호 변경 등으로 폐기된 경우입니다.
- 해결 방법:
  1. 로컬 PC에서 `clasp login`을 다시 실행해 Google 계정 재인증
  2. PowerShell에서 `Get-Content "$HOME\.clasprc.json" -Raw | Set-Clipboard` 실행
  3. GitHub 저장소 **Settings → Secrets → Actions**에서 `CLASPRC_JSON` 값을 업데이트
  4. 실패한 워크플로우에서 **Re-run failed jobs** 클릭

### 3) `DEPLOYMENT_ID` 또는 `CLASP_JSON` 형식 오류
- Secrets에 따옴표나 줄바꿈이 잘리지 않고 JSON 전체가 그대로 들어갔는지 확인합니다.
- `DEPLOYMENT_ID`는 `@HEAD`가 아닌 운영 고정 배포 ID(`AKfycb...`)여야 합니다.

---

## 이전 버전으로 복구(롤백) 절차

배포 후 예기치 않은 문제가 발생하면 기존 웹앱 URL을 유지한 채 즉시 이전 Apps Script 버전으로 되돌릴 수 있습니다.

### 방법 A: `clasp` CLI로 즉시 롤백 (권장)
```bash
# 1. 배포 버전 목록 확인 (Git 커밋 SHA와 설명으로 정상 버전 번호 확인)
clasp versions

# 2. 기존 Deployment ID를 이전 정상 버전(예: 11)으로 되돌리기
clasp deploy -i <DEPLOYMENT_ID> -V 11 -d "rollback: @11 버전으로 복구"
```

### 방법 B: Apps Script 웹 편집기에서 롤백
1. https://script.google.com 에서 프로젝트 열기
2. 우측 상단 **배포 → 배포 관리** 클릭
3. 기존 운영 배포 항목의 **수정(연필 아이콘)** 클릭
4. **버전** 드롭다운에서 이전 정상 버전을 선택한 뒤 **배포** 클릭

### 방법 C: Git 코드 자체 롤백 후 재배포
```bash
git revert <문제가_된_커밋_SHA>
git push origin main
```
*(이후 GitHub Actions가 자동으로 이전 상태의 코드를 새 버전으로 배포합니다.)*

---

## 신규 프로젝트 최초 설정 방법

1. Apps Script 프로젝트 설정 → **스크립트 속성(Script Properties)** 에 `OWNER_EMAIL` 키와 본인 Gmail 주소를 등록합니다.
2. 웹앱 배포(`실행 주체: 웹 앱에 액세스하는 사용자`, `액세스 권한: 모든 사용자`) 후 소유자 계정으로 최초 접속하면 관리자 권한과 공용 데이터 스프레드시트가 자동 초기화됩니다.
3. 앱의 **권한 관리** 메뉴에서 공동 편집자를 추가하고, 공용 스프레드시트에 편집자 공유를 부여합니다.
