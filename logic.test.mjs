// 실행: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { SilenceDetector, buildSegments, claudeRequest, clockText, dateText, dayLabel, summarySections, transcriptText } from "./logic.js";

const meeting = (extra) => ({
  title: "주간 회의", kind: "MEETING", started_at: new Date(2026, 11, 24, 19, 5).toISOString(), duration_ms: 3_700_000,
  segments: [{ speaker: "1", startMs: 0, endMs: 900, text: "시작하죠." }, { speaker: "2", startMs: 65_000, endMs: 66_000, text: "네." }],
  speaker_names: { 1: "김 과장" }, summary: null, ...extra,
});

test("시각과 날짜", () => {
  assert.equal(clockText(65_000), "1:05");
  assert.equal(clockText(3_700_000), "1:01:40");
  assert.equal(dateText(new Date(2026, 11, 24, 0, 5)), "2026년 12월 24일 오전 12:05");
  assert.equal(dateText(new Date(2026, 11, 24, 19, 51)), "2026년 12월 24일 오후 7:51");
});

test("오늘, 어제, 이전으로 나눈다", () => {
  const now = new Date(2026, 11, 24, 0, 30);
  assert.equal(dayLabel(new Date(2026, 11, 24, 0, 1), now), "오늘");
  assert.equal(dayLabel(new Date(2026, 11, 23, 23, 59), now), "어제");
  assert.equal(dayLabel(new Date(2026, 11, 22, 23, 59), now), "이전");
});

test("토큰을 화자별 문단으로 묶는다", () => {
  const segments = buildSegments([
    { text: "안녕", speaker: 1, start_ms: 0, end_ms: 100 }, { text: "하세요.", speaker: 1, start_ms: 100, end_ms: 300 },
    { text: "<end>" },
    { text: " 네.", speaker: 2, start_ms: 400, end_ms: 500 },
    { text: " 다음", speaker: 2, start_ms: 4000, end_ms: 4100 },
  ]);
  assert.deepEqual(segments.map((s) => [s.speaker, s.startMs, s.text]), [["1", 0, "안녕하세요."], ["2", 400, "네."], ["2", 4000, "다음"]]);
});

test("Claude 요청 글과 내보내기에 바꾼 화자 이름이 들어간다", () => {
  const text = claudeRequest(meeting(), ["DGCC", "HART"]);
  assert.match(text, /\n {3}3\. 할 일\n/);
  assert.match(text, /자주 쓰는 용어\(이 표기가 맞다\): DGCC, HART\n/);
  assert.match(text, /\[0:00\] 김 과장: 시작하죠\.\n\[1:05\] 화자 2: 네\.$/);
  assert.match(transcriptText(meeting()), /\*\*김 과장\*\* \[0:00\]\n시작하죠\./);
});

test("정리를 번호 제목에서 나눈다", () => {
  const summary = "## 1. 요약\n- 가\n\n**2. 결정된 것**\n없음\n3. 할 일\n- 누가: 이 대리 / 무엇을: 견적 / 언제까지: 금요일\n4. 주제별 논의 내용\n- 납기 (1:05)\n  - 3월 말\n  - [확인 필요 1:05]\n5. 확인 필요\n없음\n6. 바로잡은 용어\n없음";
  const sections = summarySections(meeting({ summary }));
  assert.deepEqual(sections.map((s) => s.id), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(sections[2].items[0].task, { who: "이 대리", what: "견적", due: "금요일" });
  assert.deepEqual(sections[3].items[0], { text: "납기 (1:05)", details: ["3월 말", "[확인 필요 1:05]"] });
  assert.deepEqual(summarySections(meeting({ summary: "제목 없는 글" })), []);
});

test("일정한 소음은 조용함으로, 말소리는 말소리로 본다", () => {
  const detector = new SilenceDetector();
  for (let i = 0; i < 120; i++) detector.add(-48, 1000);
  assert.ok(detector.silenceMs >= 100_000);
  detector.add(-20, 1000);
  detector.add(-20, 1000);
  assert.equal(detector.silenceMs, 0);
});
