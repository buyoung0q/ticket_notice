# ticket_notice

**CGV 용산아이파크몰 IMAX의 새 예매 회차를 감지해 Discord 채널에 알리는 서비스**입니다. 영화·날짜·시간 제한 없이 공개 상영표를 확인합니다. 첫 조회를 기준선으로 저장하고 이후 새 영화/날짜/회차만 알립니다. 잔여석 수의 변화는 새 오픈 알림이 아닙니다.

자동 좌석 선택은 별도 저장소 [ticet_auto_click](https://github.com/buyoung0q/ticet_auto_click)에서 필요할 때 실행합니다. 이 저장소에는 로그인 명령, 좌석 선택, 주문·결제 기능이 없습니다.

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

`notify-test`는 실제 채널에 연결 확인 메시지를 보냅니다. `inspect`는 조회만 하고, `watch --once`는 한 번 조회해 기준선과 미전송 알림을 처리합니다. `status`로 저장된 상태를 확인하고 Ctrl+C로 중지합니다. CLI 사용법은 `npm run cgv -- help`입니다.

현재 Discord 연동은 **웹훅으로 알림을 보내는 방식**입니다. Discord 앱 봇 토큰이나 슬래시 명령(`/상태`, `/구독`)은 구현하지 않았습니다.

## 감시 설정

`examples/cgv-yongsan-imax.json`에는 알림 설정만 있습니다.

| 설정 | 기본값 |
|---|---|
| 대상 | 용산아이파크몰 IMAX 모든 영화·시간 |
| 달력 범위 | 최대 32일 중 조회 가능한 날짜 |
| 반복 | 전체 조회 완료 후 180초 대기 |
| 날짜 간 대기 | 최소 1.5초 |
| 최초 기존 회차 알림 | 끔 (`notifyExisting=false`) |

`--config <json>`으로 다른 설정 파일을 사용할 수 있습니다. 현재 극장과 형식은 용산 IMAX로 고정 검증합니다. 회차가 상영표에 공개되고 예매 가능해진 뒤 감지하는 방식입니다. 내부 오픈 예약 시각을 예측하지 않습니다.

## 서버 실행

Docker Engine과 Compose가 설치된 서버에서 다음 순서로 확인합니다. `.env`에 실제 웹훅을 직접 설정하세요.

```sh
cp .env.example .env
docker compose build
docker compose run --rm ticket-notice node scripts/ticketcgv.mjs notify-test
docker compose run --rm ticket-notice node scripts/ticketcgv.mjs inspect
docker compose run --rm ticket-notice node scripts/ticketcgv.mjs watch --once
docker compose up -d
docker compose logs --tail=100 -f
docker compose ps
```

중지: `docker compose down`. named volume에 기준선과 미전송 알림이 유지됩니다. `down -v`는 상태를 삭제하므로 일반 중지에는 사용하지 않습니다. 외부 서비스 포트를 열지 않습니다. 접근 차단 시 재시도 폭주를 막기 위해 `restart: "no"`이며 서버 재부팅 후 상태 확인과 수동 시작이 필요합니다.

**Docker 구성은 준비됐지만 실제 서버 배포는 검증하지 않았습니다.** 원본 구현의 실조회 성공은 로컬의 화면이 있는 Chrome에서 확인했습니다. 이 환경에서는 headless/직접 HTTP 조회가 제한됐고 컨테이너는 기본 headless Chromium이므로, 서버의 `inspect`와 `watch --once` 성공을 확인하기 전에는 운영 가능하다고 판단하면 안 됩니다. 접속 제한이 발생하면 오류를 알리고 종료합니다.

## 운영 상태와 중복 방지

```sh
npm run cgv -- status
docker compose exec ticket-notice node scripts/ticketcgv.mjs status
```

- `runtime/cgv/monitor.json`: 본 회차와 미전송 알림. 전송 전 저장하고 성공한 알림을 개별 확인합니다.
- `latest-scan.json`: 마지막 전체 조회 결과. 중간 오류를 빈 정상 결과로 저장하지 않습니다.
- `health.json`: `OK`, `DELIVERY_PENDING`, `ERROR`. `OK`가 15분 이상 갱신되지 않으면 컨테이너 상태 검사에 실패합니다.
- `browser.lock`: 동일 실행 데이터의 중복 사용 방지. 강제 종료 후 남은 잠금은 프로세스 종료 여부를 확인한 뒤 수동 처리합니다.

네트워크 단절이나 전송 직후 프로세스 종료가 발생하면 메시지가 중복될 수 있습니다. 실패한 알림은 다음 정상 조회 후 다시 처리합니다. 새 회차가 없다는 것과 감시 실패를 구분해 표시합니다.

이전 실행기에서 전환할 때 기존 프로세스를 먼저 종료하고, 필요하면 `monitor.json`을 새 로컬 런타임으로 복사해 기준선을 이어받을 수 있습니다. 원본 실행 기록과 실제 `.env`는 저장소에 포함하지 않았습니다. 원본/새 실행기를 동시에 같은 채널로 운영하면 중복 알림이 올 수 있습니다.

## 검증 범위

분리 후 자동 테스트 42개 통과: 조회 응답 검증, 기준선·중복 방지, 전송 실패·재시도, 상태 저장, 예매 명령 거부와 좌석 조작 메서드 부재. 분리한 코드의 독립 설치 후 `inspect --visible`로 2026-11-28 15:19 KST에 용산 IMAX 52개 회차 실조회를 완료했습니다. Discord 전송은 원본 구현에서 확인했으며 이 분리 검증에서는 중복 테스트 메시지를 보내지 않았습니다. 이 저장소 분리는 서버 배포나 명령형 봇 구현을 포함하지 않습니다.

원본 출처와 라이선스는 [NOTICE.md](NOTICE.md), [LICENSE](LICENSE)를 참조하세요.
