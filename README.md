# 회의기록 사이트

브라우저로 녹음하고, Soniox로 받아쓰고, Claude로 정리합니다. 로그인하면 어느 PC에서나 자기 기록만 보입니다.

- 서버 코드는 없습니다. 화면은 GitHub Pages, 로그인·기록·음성은 Supabase(`schema.sql`)에 있습니다.
- Soniox와 Claude API 키는 쓰는 사람의 브라우저에만 저장됩니다. 코드에 넣지 마세요.
- `index.html`은 처음 화면(`landing.css`, `landing.js`), `app.html`은 로그인과 노트 화면(`style.css`, `app.js`)입니다.
- `main`에 올리면 1~2분 뒤 사이트에 반영됩니다.
- 시험: `node --test`
- 정리 규칙(`logic.js`)은 iPhone·안드로이드 앱과 같게 유지합니다.
