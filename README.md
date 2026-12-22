# 내 결정 보드

Orca 오른쪽 사이드바에서 **답 필요** 세션을 오래 기다린 순으로 보여줍니다. 카드를 펼치면 최근 출력이 최대 20줄 보입니다. **세션 열기**로 이동해 답장하거나 권한을 승인하세요. 완료 카드는 **확인함**으로 숨길 수 있습니다.

## 다른 컴퓨터에 설치하기

Orca 1.4.259 이상을 실행하고 Settings → Plugins에서 플러그인을 켭니다. 이 비공개 저장소를 읽을 수 있도록 Orca가 실행되는 컴퓨터에서 Git 인증을 설정하세요. GitHub CLI를 쓴다면 최초 한 번 다음 명령을 실행합니다.

```sh
gh auth login
gh auth setup-git
```

Git 인증이 되어 있으면 바로 설치할 수 있습니다.

```sh
orca plugin install devnoyo0123/orca-my-board
```

처음에는 `approval_required`에서 멈춥니다. 저장소와 권한을 검토하고, 동의하면 출력된 `--approve` 포함 명령을 실행하세요. 오른쪽 사이드바의 종 아이콘에서 보드를 엽니다.

- 이 플러그인은 사용자 계정 권한으로 워커를 실행합니다. 에이전트 상태와 터미널 출력을 읽고 세션 이동에 `workspace:write`를 사용합니다. `terminal:send` 권한을 요청하지 않습니다.
- GitHub에는 플러그인 코드만 보관합니다. 각 보드는 해당 Orca 호스트의 세션을 표시하며, 터미널 출력과 확인 상태를 GitHub로 동기화하지 않습니다.

## 업데이트 및 삭제

GitHub에서 설치한 보드는 아래 명령으로 최신 버전 태그를 가져옵니다.

```sh
orca plugin update devnoyo0123.my-board
```

삭제하려면 다음 명령을 실행합니다.

```sh
orca plugin uninstall devnoyo0123.my-board
```

## 로컬 개발

```sh
orca plugin types .
orca plugin test .
orca plugin check .
npx -p typescript tsc --noEmit -p .
orca plugin dev watch .     # 개발용 로드, Ctrl-C로 해제
```

- `src/worker.ts`: 세션 수집, 정렬, 상태바 개수
- `src/panel.tsx`: 사이드바 화면
- `src/protocol.ts`: 둘 사이의 요청/응답 타입
