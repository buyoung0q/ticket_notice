# ticket_notice

**CGV 용산아이파크몰 IMAX의 예매 오픈과 예매 준비중 전환을 감지해 Discord 채널로 알리는 서비스**입니다. 영화·날짜·시간 제한 없이 공개 상영표를 확인합니다.

자동 좌석 선택은 별도 저장소 [ticet_auto_click](https://github.com/buyoung0q/ticet_auto_click)에서 필요할 때 실행합니다. 이 저장소에는 로그인 명령, 좌석 선택, 주문·결제 기능이 없습니다. Discord 연동은 **웹훅 알림**이며 앱 봇 토큰이나 슬래시 명령은 사용하지 않습니다.

## 알림 동작

| 발견한 변화 | 알림 |
|---|---|
| 새 예매 가능 회차 | 예매 오픈 |
| 처음 발견한 준비중 회차 | 예매 준비중 (첫 실행에서도 전송) |
| 기존 회차가 준비중으로 전환 | 예매 준비중 |
| 준비중 또는 예매 종료였던 회차가 예매 가능/매진으로 전환 | 예매 오픈 |
| 잔여석 변화, 예매 가능 ↔ 매진 | 추가 알림 없음 |
| 일시 조회 오류, 수동 확인이 필요한 중단, 조회 복구 | 감시 상태 알림 |

처음 실행할 때 이미 열려 있는 회차는 날짜별 기준선으로 저장하고 알리지 않습니다. `notifyExisting=true`이면 이 회차도 알립니다. 준비중 전환과 재오픈은 상태 변화마다 구분해서 기록하므로 같은 상태를 반복 조회해도 알림을 중복 생성하지 않습니다. 잠깐 사라졌다 같은 상태로 돌아온 회차도 다시 알리지 않습니다.

**한 날짜의 조회가 검증되면 즉시 저장하고 전송 작업을 깨웁니다.** 전체 날짜 조회 완료를 기다리지 않으며, Discord 응답이 늦어도 다른 날짜를 계속 조회합니다. 미전송 알림은 디스크에 보관하고 전송 성공 후 개별 제거합니다.

이는 주기적으로 공개 상영표를 읽는 방식입니다. CGV가 오픈하는 바로 그 순간의 수신을 보장하는 푸시 방식은 아닙니다. 조회 간격·페이지 처리 시간·다른 날짜의 대기 작업·Discord 전송 지연이 추가될 수 있습니다. 내부 오픈 예약 시각은 확인하거나 예측하지 않습니다.

## 설치와 로컬 검증

Node.js 22 이상과 Chrome이 필요합니다.

```powershell
npm ci
Copy-Item .env.example .env
npm test
```

macOS/Linux에서는 `cp .env.example .env`를 사용합니다. Discord 채널의 **채널 편집 → 연동 → 웹훅**에서 만든 URL을 `.env`의 `DISCORD_WEBHOOK_URL`에 설정합니다.

```powershell
npm run cgv -- notify-test
npm run cgv -- inspect --visible
npm run cgv -- watch --visible --once
npm run cgv -- watch --visible
```

`notify-test`는 채널에 실제 연결 확인 메시지를 보냅니다. `inspect`는 조회만 합니다. `watch --once`는 조회 가능한 모든 날짜를 한 번씩 확인하며 날짜마다 알림을 처리합니다. 마지막에 미전송 알림이 있거나 조회가 실패하면 종료 코드 1을 반환합니다. 지속 감시는 `--once` 없이 실행하고 Ctrl+C로 중지합니다.

## 감시와 복구 설정

`examples/cgv-yongsan-imax.json`의 기본값입니다. `--config <json>`으로 다른 파일을 지정할 수 있으며 대상은 용산 IMAX로 고정 검증합니다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `scanDays` | 32 | 달력의 최대 32일 중 활성 날짜 조회 |
| `pollSeconds` | 180초 | 일반 날짜 조회 완료 후 다음 확인까지 대기; 달력도 이 간격으로 갱신 |
| `priorityPollSeconds` | 15초 | 준비중 회차가 있는 날짜 조회 완료 후 다음 확인까지 대기 |
| `requestDelayMs` | 1,500ms | 날짜 선택 후 최소 안정화 대기 |
| `notifyExisting` | false | 최초 기준선의 이미 열린 회차 알림 여부 |
| `retryBaseSeconds` | 10초 | 일시 조회 오류의 첫 재시도 대기 |
| `retryMaxSeconds` | 300초 | 지수 증가 재시도 대기의 상한 |
| `maxConsecutiveFailures` | 6회 | 연속 실패 시 수동 확인 상태로 전환 |
| `notificationRetrySeconds` | 30초 | Discord 실패 후 재전송 대기 |

준비중 회차가 사라지거나 오픈하면 해당 날짜를 일반 주기로 돌립니다. 우선 날짜를 연속 두 번 처리한 뒤 일반 날짜에도 기회를 주어 새 날짜 발견이 계속 진행되도록 했습니다. 조회는 하나의 브라우저에서 순차 처리하므로 15초는 재조회 예약 간격이며 실제 감지 시간의 상한은 아닙니다. 한국 날짜가 바뀌면 달력을 갱신합니다.

브라우저 연결 끊김·응답 시간 초과 같은 일시 오류는 브라우저를 닫고 대기 후 새로 열어 재시도합니다. CGV 또는 Discord가 `Retry-After`를 보내면 그보다 일찍 재시도하지 않습니다. Discord 전송 재시도는 상영표 조회와 독립적으로 동작합니다.

명시적 접근 제한·로그인 요구·응답 형식 변경 또는 연속 6회 조회 실패는 `blocked.json`에 저장합니다. 이때 서비스는 살아 있지만 CGV 조회를 멈추며, 재시작해도 이 상태를 유지합니다. 원인을 해결한 후 다음 명령으로 재개합니다.

```sh
npm run cgv -- status
npm run cgv -- resume
```

실행 중인 감시 프로세스는 차단 기록이 지워지면 새 브라우저로 재개합니다. 프로세스를 종료했다면 `watch --visible`도 다시 실행하세요. `resume`은 접근 제한을 우회하는 기능이 아닙니다.

## 서버 실행

Docker Engine과 Compose가 설치된 서버에서 `.env`를 설정하고 먼저 실제 조회를 확인합니다.

```sh
cp .env.example .env
# .env에 DISCORD_WEBHOOK_URL을 설정한 뒤 실행
docker compose build
docker compose run --rm ticket-notice node scripts/ticketcgv.mjs notify-test
docker compose run --rm ticket-notice xvfb-run -a node scripts/ticketcgv.mjs inspect --visible
docker compose run --rm ticket-notice xvfb-run -a node scripts/ticketcgv.mjs watch --visible --once
docker compose up -d
docker compose logs --tail=100 -f
docker compose ps
```

컨테이너는 Xvfb 가상 화면에서 Chromium을 실행합니다. `restart: unless-stopped`로 프로세스 비정상 종료와 서버 재부팅 뒤 다시 시작하며, Docker 데몬도 서버 부팅 시 시작되어야 합니다. `blocked.json`이 있는 경우에는 재시작 후에도 조회를 재개하지 않습니다. Docker의 `unhealthy` 표시는 상태 보고이며 자체 재시작 조건이 아닙니다.

```sh
docker compose exec ticket-notice node scripts/ticketcgv.mjs status
# 원인을 해결한 뒤 조회 재개
docker compose exec ticket-notice node scripts/ticketcgv.mjs resume
# 서비스 중지
docker compose down
```

named volume에 기준선·미전송 알림·중단 기록·브라우저 프로필을 유지합니다. `down -v`는 이 데이터를 삭제하므로 일반 중지에는 사용하지 않습니다. 외부 서비스 포트는 열지 않습니다. 커널 파일 잠금(`flock`)으로 같은 volume의 동시 실행을 막고 프로세스 종료 시 잠금을 해제합니다. 지속 감시 중에는 별도 `inspect`/`watch`를 실행하지 말고 `status`를 사용하세요.

**Docker 구성과 실제 서버 배포는 아직 실행 검증하지 않았습니다.** 로컬의 화면이 있는 Chrome에서 실조회를 확인했습니다. 가상 화면을 쓴다고 서버 IP나 브라우저에 대한 CGV 접근 제한이 해결되는 것은 아닙니다. 배포할 서버에서 위의 `inspect`와 `watch --once` 성공을 확인해야 합니다.

## 운영 데이터와 전송 보장

- `runtime/cgv/monitor.json`: 회차별 마지막 상태, 확인한 날짜, 우선 조회 날짜, 미전송 알림. 이전 v1 기록은 v2로 자동 변환합니다.
- `dates/YYYY-MM-DD.json`: 지속 감시에서 날짜별 마지막 정상 조회 결과.
- `latest-scan.json`: `inspect`의 마지막 전체 조회 결과.
- `health.json`: `STARTING`, `OK`, `RETRYING`, `BLOCKED`와 별도의 Discord 전송 상태. 정상 조회가 15분 이상 없거나 전송 대기 상태이면 컨테이너 상태 검사에 실패합니다.
- `blocked.json`: 수동 확인이 필요한 조회 중단 사유.
- `browser.lock`: 로컬 중복 실행 방지. 강제 종료 후 남은 경우 프로세스 종료 여부를 확인한 뒤 수동 처리합니다. 컨테이너 진입점에서는 대신 `service.lock`에 커널 잠금을 사용합니다.

Discord가 메시지를 받았지만 응답이 끊겼거나 성공 기록 전에 프로세스가 종료되면 재전송이 중복될 수 있습니다. 메시지의 알림 ID로 같은 이벤트인지 확인할 수 있습니다. 조회 실패를 빈 정상 결과로 처리하지 않으며, 앞서 확인하고 저장한 날짜의 기록은 뒤 날짜의 오류에도 유지됩니다.

이전 실행기에서 전환할 때 기존 프로세스를 먼저 종료하고 필요하면 `monitor.json`을 새 런타임으로 복사하세요. 두 실행기를 같은 채널에 동시에 연결하면 중복 알림이 올 수 있습니다. 실제 `.env`, 웹훅, 실행 기록은 저장소에 포함하지 않습니다.

## 검증 범위

자동 테스트 57개 통과: 준비중·오픈 상태 전환, 기존 기록 변환, 우선 조회와 일반 날짜 처리, 날짜별 즉시 전송, 전송 중 새 이벤트 보존, Discord 대기 중 조회 지속, 조회 재시도·영구 중단 기록·수동 재개, 응답 검증, 상태 저장과 기존 기능 회귀 검사.

2026-11-28 15:42 KST에 `watch --visible --once`로 활성 날짜 18개, 용산 IMAX 52개 회차를 확인했습니다. 기준선 저장을 완료했고 미전송 알림은 0개였습니다. 당시 준비중 IMAX 회차가 없어 실제 전환에 따른 Discord 알림은 이 실조회에서 발생하지 않았으며, 해당 흐름은 자동 테스트로 검증했습니다. 서버 배포와 장시간 운영 검증은 별도로 필요합니다.

원본 출처와 라이선스는 [NOTICE.md](NOTICE.md), [LICENSE](LICENSE)를 참조하세요.
