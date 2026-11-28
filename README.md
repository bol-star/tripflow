# TripFlow — 여행 스케쥴 & 경로 플래너

여행 제목 전환, 날짜별 경로 지도(구글 지도 한글 타일), 일정 보기·작성 분리, 장소·경로별 주변 맛집·카페·관광 추천 기능을 담은 단일 HTML 웹앱입니다.

## 주요 기능
- 상단 토글로 여러 여행 일정 전환 및 새 여행 추가
- 날짜별 색상 마커·경로선 표시 및 구글 지도 길찾기 연동
- `일정 보기` / `작성 · 편집` 페이지 분리 (장소 검색·지도 클릭 좌표 지정, 이동 수단·소요 시간·예상 경비·준비물 체크리스트)
- 각 장소의 **주변 추천** 및 이동 구간·날짜별 **경로 추천** (반경 200m~10km, 오픈 지도 통합 검색 + 선택형 카카오 REST API + Google 장소 검색 공용 서버)

## Google 장소 검색 공용 서버 (`google-proxy.gs`)
- 앱은 Google Places를 직접 부르지 않고, Google Apps Script 웹 앱(`google-proxy.gs`)을 거쳐서 부릅니다.
- 누가 어느 브라우저·기기에서 검색하든 호출 수를 이 서버 한 곳에서 셉니다. 한 달 1,000회(Nearby Search Enterprise 무료 한도)가 되면 Google을 더 부르지 않고, 앱은 Google 없이 검색합니다.
- 월 기준은 Google 청구와 같은 미국 태평양 시간입니다. 같은 장소·반경 검색은 30분 동안 서버에 저장해 두고 다시 쓰며, 이때는 횟수가 늘지 않습니다.
- Google 키는 코드에 없습니다. Apps Script **프로젝트 설정 > 스크립트 속성**의 `GOOGLE_PLACES_KEY`에만 저장합니다. (키 제한: API는 Places API (New)만)
- 코드를 바꿨다면 Apps Script에서 **배포 > 배포 관리 > 수정 > 버전: 새 버전**으로 다시 배포해야 반영됩니다. 웹 앱 주소는 `index.html`의 `GOOGLE_PROXY_URL`에 있습니다.

## GitHub Pages로 바로 배포하기
1. 이 폴더(`index.html`, `README.md`)를 GitHub 저장소에 푸시합니다.
2. GitHub 저장소 상단 **Settings > Pages**로 이동합니다.
3. **Build and deployment > Branch**에서 `main` (또는 `master`) 브랜치와 `/ (root)` 폴더를 선택하고 **Save**를 누릅니다.
4. 잠시 후 발급되는 `https://<내아이디>.github.io/<저장소이름>/` 주소로 접속해 사용할 수 있습니다.
