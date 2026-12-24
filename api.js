// Soniox(받아쓰기)와 Claude(정리)를 브라우저에서 바로 부른다. 요청 내용은 앱(Api.kt)과 같다.
import { buildSegments } from "./logic.js";

/** 사용자에게 그대로 보여 줄 수 있는 오류. transient면 잠시 뒤 다시 시도할 만하다. */
export class ApiError extends Error {
  constructor(message, status = 0, transient = false) {
    super(message);
    this.status = status;
    this.transient = transient;
  }
}

async function request(url, options) {
  try {
    return await fetch(url, options);
  } catch {
    throw new ApiError("인터넷 연결이 끊겨 끝내지 못했어요.", 0, true);
  }
}

// ---------- Soniox ----------

async function soniox(key, method, path, body) {
  const isForm = body instanceof FormData;
  const response = await request(`https://api.soniox.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, ...(body && !isForm && { "Content-Type": "application/json" }) },
    body: isForm || !body ? body : JSON.stringify(body),
  });
  const { status } = response;
  if (response.ok) return status === 204 ? null : response.json();
  const detail = await response.json().catch(() => ({}));
  const message = {
    401: "Soniox API 키가 올바르지 않아요. 설정에서 확인해 주세요.",
    402: "Soniox 잔액이나 예산이 모두 소진됐어요. Soniox 콘솔에서 확인해 주세요.",
    403: "이 Soniox API 키에 파일 업로드 또는 비동기 전사 권한이 없어요.",
  }[status] ?? `Soniox 오류 ${status}: ${detail.message ?? "알 수 없는 오류"}`;
  throw new ApiError(message, status, status === 408 || status === 429 || status >= 500);
}

export async function uploadToSoniox(key, audio, extension) {
  const form = new FormData();
  form.append("file", audio, `meeting.${extension}`);
  return (await soniox(key, "POST", "files", form)).id;
}

export async function startTranscription(key, fileId, topic, terms) {
  const body = {
    model: "stt-async-v6",
    file_id: fileId,
    enable_speaker_diarization: true,
    language_hints: ["ko", "en"],
    context: { general: [{ key: "topic", value: topic }], ...(terms.length && { terms }) },
  };
  return (await soniox(key, "POST", "transcriptions", body)).id;
}

/** 전사가 끝날 때까지 기다렸다가 화자별 문단을 돌려준다. */
export async function waitForTranscript(key, id) {
  for (let wait = 2000; ; wait = Math.min(wait * 1.5, 15_000)) {
    const job = await soniox(key, "GET", `transcriptions/${id}`);
    if (job.status === "completed") break;
    if (job.status === "error" || job.status === "failed") {
      const reason = {
        organization_balance_exhausted: "Soniox 잔액이 없어요. 콘솔의 Billing에서 충전한 뒤 '다시 시도'를 눌러 주세요.",
        organization_monthly_budget_exhausted: "Soniox 월 예산 한도에 도달했어요. 콘솔에서 한도를 올린 뒤 '다시 시도'를 눌러 주세요.",
        project_monthly_budget_exhausted: "Soniox 월 예산 한도에 도달했어요. 콘솔에서 한도를 올린 뒤 '다시 시도'를 눌러 주세요.",
        invalid_audio_file: "Soniox가 녹음 파일을 읽지 못했어요. 재생 버튼으로 소리가 나는지 확인해 주세요.",
      }[job.error_type] ?? "Soniox가 전사하지 못했어요. '다시 시도'를 눌러 주세요.";
      const detail = [job.error_type, job.error_message].filter(Boolean).join(": ");
      throw new ApiError(detail ? `${reason} (${detail})` : reason, 404);
    }
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
  return buildSegments((await soniox(key, "GET", `transcriptions/${id}/transcript`)).tokens);
}

/** Soniox는 스스로 지우지 않으므로 서버에 남은 음성과 글을 지운다. 이미 없으면(404) 지운 것으로 본다. */
export async function deleteFromSoniox(key, transcriptionId, fileId) {
  for (const path of [transcriptionId && `transcriptions/${transcriptionId}`, fileId && `files/${fileId}`]) {
    if (!path) continue;
    await soniox(key, "DELETE", path).catch((error) => {
      if (error.status !== 404) throw error;
    });
  }
}

// ---------- Claude ----------

function claudeError(status, detail) {
  if (detail?.includes("credit balance")) return new ApiError("이번 달 Claude API 크레딧을 다 썼거나 아직 들어오지 않았어요.", status);
  if (status === 401) return new ApiError("Claude API 키가 올바르지 않아요. 설정에서 확인해 주세요.", status);
  if (status === 429 || status >= 500) return new ApiError(`Claude가 지금 바빠요. 잠시 뒤 다시 눌러 주세요. (${status})`, status);
  return new ApiError(`Claude 오류 ${status}: ${detail ?? "알 수 없는 오류"}`, status);
}

export async function summarize(key, prompt) {
  // 답이 나오는 동안 연결이 끊기지 않도록 stream으로 받는다.
  const response = await request("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2026-10-21",
      "anthropic-beta": "server-side-fallback-2026-07-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: "claude-opus-5-6",
      max_tokens: 64_000,
      stream: true,
      output_config: { effort: "high" },
      fallbacks: "default",
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!response.ok) throw claudeError(response.status, (await response.json().catch(() => null))?.error?.message);

  let text = "";
  let stopReason = null;
  let buffer = "";
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        if (event.type === "content_block_delta" && event.delta.type === "text_delta") text += event.delta.text;
        if (event.type === "message_delta") stopReason = event.delta.stop_reason ?? stopReason;
        if (event.type === "error") throw claudeError(529, event.error?.message);
      }
    }
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError("Claude 응답을 끝까지 받지 못했어요.");
  }
  if (stopReason === "end_turn" && text.trim()) return text.trim();
  if (stopReason === "refusal") throw new ApiError("Claude가 이 녹음의 정리를 거절했어요.");
  if (stopReason === "max_tokens") throw new ApiError("정리가 너무 길어 중간에 끊겼어요.");
  throw new ApiError("Claude 응답을 끝까지 받지 못했어요.");
}
