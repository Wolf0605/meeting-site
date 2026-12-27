// Supabase: 로그인, 기록(meetings 표), 음성 파일(recordings 보관함). 누가 무엇을 볼 수 있는지는 schema.sql이 정한다.
import { ApiError } from "./api.js";
import { SUPABASE_KEY, SUPABASE_URL } from "./config.js";

const client = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { flowType: "pkce" } });
const meetings = () => client.from("meetings");
const recordings = () => client.storage.from("recordings");

function unwrap({ data, error }) {
  if (!error) return data;
  if (/fetch|network/i.test(error.message)) throw new ApiError("인터넷 연결이 끊겨 끝내지 못했어요.", 0, true);
  throw new ApiError(`저장소 오류: ${error.message}`);
}

export const onUserChange = (callback) =>
  // 콜백 안에서 바로 저장소를 부르면 멈출 수 있어 한 박자 늦춘다.
  client.auth.onAuthStateChange((_, session) => setTimeout(() => callback(session?.user ?? null)));
/** 구글 로그인 화면으로 넘어간다. 끝나면 이 주소로 돌아온다. */
export const signIn = async () => unwrap(await client.auth.signInWithOAuth({
  provider: "google",
  options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: "select_account" } },
}));
/** 구글에 다녀왔는데 로그인이 안 됐으면 그 까닭을, 아니면 null을 준다. */
export async function signInProblem() {
  const { error } = await client.auth.initialize();
  if (!error) return null;
  history.replaceState(null, "", location.pathname);
  return error.details?.error === "access_denied" ? "로그인을 취소했어요." : "로그인하지 못했어요. 다시 해 주세요.";
}
export const signOut = () => client.auth.signOut({ scope: "local" });
export const saveTerms = async (terms) => unwrap(await client.auth.updateUser({ data: { terms } })).user;

// "내 다른 기기에서도 API 키 쓰기"를 켠 사람의 키. 줄이 없으면 꺼진 것이고, 값이 null이면 아직 넣지 않은 키, 빈 글이면 지운 키다.
const apiKeys = () => client.from("api_keys");
export const getKeys = async () => unwrap(await apiKeys().select("soniox,claude").maybeSingle());
export const shareKeys = async (userId, keys) => unwrap(await apiKeys().upsert({ user_id: userId, ...keys }, { onConflict: "user_id" }));
export const changeKeys = async (userId, keys) => unwrap(await apiKeys().update(keys).eq("user_id", userId));
export const removeKeys = async (userId) => unwrap(await apiKeys().delete().eq("user_id", userId));

export const listMeetings = async () => unwrap(await meetings()
  .select("id,title,kind,started_at,duration_ms,status").order("started_at", { ascending: false }));
/** 검색에 쓸 받아쓴 글과 정리 */
export const listTexts = async () => unwrap(await meetings().select("id,summary,segments"));
export const getMeeting = async (id) => unwrap(await meetings().select().eq("id", id).maybeSingle());
export const updateMeeting = async (id, changes) => unwrap(await meetings().update(changes).eq("id", id).select().single());

/** 음성을 올리고 기록을 만든다. 중간에 끊겨 다시 불러도 두 번 만들어지지 않는다. */
export async function addMeeting(recording, audio) {
  const path = `${recording.userId}/${recording.id}.${recording.extension}`;
  const { error } = await recordings().upload(path, audio, { contentType: recording.mimeType.split(";")[0] });
  if (/row-level security/i.test(error?.message)) throw new ApiError("서버에 음성을 둘 공간(한 사람당 300MB)이 다 찼어요. 오래된 기록을 지운 뒤 다시 올려 주세요.");
  if (error && !/exists/i.test(error.message)) unwrap({ error });
  unwrap(await meetings().upsert({
    id: recording.id, title: recording.title, kind: recording.kind, started_at: recording.startedAt,
    duration_ms: recording.durationMs, audio_path: path,
  }, { ignoreDuplicates: true }));
}

export const downloadAudio = async (meeting) => unwrap(await recordings().download(meeting.audio_path));

export async function deleteMeeting(meeting) {
  if (meeting.audio_path) unwrap(await recordings().remove([meeting.audio_path]));
  unwrap(await meetings().delete().eq("id", meeting.id));
}
