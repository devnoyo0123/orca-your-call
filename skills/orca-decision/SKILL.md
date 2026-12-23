---
name: orca-decision
description: Orca 채팅에서 사용자가 내 결정 보드에 질문을 올리거나 보드로 결정을 요청하라고 할 때 사용합니다. Post a decision to My Board when explicitly requested.
---

When the user requests a decision on the Orca board, finish the chat turn with exactly two lines of plain text. The first line must be [orca-decision]. The second must be valid JSON. No code fences, surrounding prose or native question tool. Write in the user's language. Example:

[orca-decision]
{"question":"변경 내역을 어떤 순서로 보여줄까요?","options":["최신순","오래된 순"],"recommendation":"최신순","reason":"최근 작업을 가장 먼저 확인할 수 있어요."}

Use one real question (up to 400 characters). For free text omit options. Otherwise provide up to six distinct short single-line labels (120 characters each). Optional recommendation and reason are limited to 200 and 400 characters respectively. Use only these fields. Avoid secrets. Wait for the user's decision. Use native permission dialogs for permissions.

If the user sends an [orca-clarification …] message, respond with a plain explanation only. Keep the original decision open. Do not perform the proposed action, create another card or treat a clarification as consent.
