import { describe, expect, it } from "vitest";

import { redactLog, redactLogText, redactRoomMemory, redactSecrets, redactSecretsInText, StreamSecretMasker } from "./redact";

const secrets = [
  ...["password", "passcode", "wifi password", "passphrase"]
    .flatMap((name) => [" is ", ": ", "="].map((sep) => [`${name}${sep}sesame42`, "sesame42"])),
  ["wifi password is Hx7!kq92", "Hx7!kq92"],
  ["wifi password is bluefish42", "bluefish42"],
  ["PASSWORD IS hunter2", "hunter2"],
  ["passcode: 1234", "1234"],
  ["passphrase is open-sesame!", "open-sesame!"],
  ['passcode = "1234"', "1234"],
  ["비밀번호는 bluefish42", "bluefish42"],
  ["비밀번호: 4471", "4471"],
  ["WiFi비밀번호는 bluefish42", "bluefish42"],
  ['password is "abc-K7PQ2M-def"', "abc-K7PQ2M-def"],
  ["password is abc-K7PQ2M-def", "abc-K7PQ2M-def"],
  ['passphrase is "abc1-sk-ant-abcdefghijklmnop-def"', "abc1-sk-ant-abcdefghijklmnop-def"],
  ["K7PQ2M", "K7PQ2M"],
  ["invite code K7MZ3Q", "K7MZ3Q"],
  ["group code K7MZ3QPA", "K7MZ3QPA"],
  ["join (2ABCDE)!", "2ABCDE"],
];

const walker = [
  "The code is ready.",
  "exit code: 1 and error code: 404",
  "the password is stored in .env",
  "use color #3B82F6 and #E5E7EB",
  "my pin is on the fridge",
  "...and the code is clean now",
];

const ordinary = [
  ...walker,
  "the code is in README.md",
  "pin the tab",
  "passwords must be 8 chars",
  "password is sesame",
  "pin=7",
  "HELLO!",
  "K7PQ2MZ",
  "prefixK7PQ2M",
  "K7PQ2M_suffix",
  "한K7PQ2M글",
  "prefixAB2345",
  "K7PO2M",
  "K7PI2M",
  "K7PQ0M",
  "K7PQ1M",
  "k7pq2m",
  "password: leave blank for now",
  "password = getpass.getpass()",
  'password = request.form["password"]',
  "password = $DB_PASSWORD",
  "code is wkr1:pc.relay.example:inv-1",
];

/** The password stands between « ». */
const korean = [...`
비밀번호는 «고양이1234» 입니다 | token: «한글비밀번호1234» | 비밀번호는 «고양이1234» | 비밀번호는 «고양이1234»입니다. | 비밀번호가 «토끼99!ab»예요 | 비밀번호는 «사과나무987»이에요 | 비밀번호는 «바다2026» 로 바꿔요
비밀번호는 «바다2026»으로 바꿨어요 | password: «강아지5151» | Password: «햇살77#xy» 입니다 | DB_PASSWORD=«구름123» | password = '«별빛0000»' | {"password": "«컴퓨터8282»"}
비밀번호: «암호9999» | 비밀번호 : «무지개1357» | 비밀번호는 «우유2468»야 | 비밀번호는 «커피1111»이고 아이디는 mina예요 | 비밀번호는 «초콜릿3141», 아이디는 mina | 비밀번호는 «피자2718». 잊지 마세요
비밀번호는 «치킨1618» (대문자 없음) | 아이디 mina / 비밀번호: «라면2024» / 와이파이 cafe | 비밀번호는 **«불고기7777»**입니다 | 비밀번호는 "«떡볶이8888»"예요 | **비밀번호:** «순대9990»
비밀번호가 «냉면4321»인데 안 돼요 | 비밀번호는 «비빔밥8765»였어요 | 비밀번호는 «삼겹살1359»라고 했어요 | 비밀번호는 «족발!@#» | 비밀번호는 «보쌈7531!» | 비밀번호는«막걸리9510» | 와이파이 비밀번호는 «소주1479»임
비밀번호는 «고양이1234cat»입니다 | 비밀번호는 «고양이@2026!»예요 | 비밀번호는 «숫자1234»예요 | access_token: «만두3333»; | 비밀번호는 «고양이1234»에요 | 비밀번호는 «고양이1234»요 | 비밀번호는 «고양이1234»다.
비밀번호는 «고양이1234»ㅋㅋ | 비밀번호는 «고양이1234» 임 | https://x.kr/?token=«고양이1234»&user=mina | 비밀번호는 «고양이1234»이었어요 | 비밀번호가 «고양이1234»로 변경됐어요 | 비밀번호는: «고양이1234»
비밀번호=«고양이1234» | 비밀번호는 «고양이1234?» | 비밀번호는 «고양이1234»로 해 주세요 | 비밀번호는 «고양이1234» 맞아요? | 비밀번호는 «고양이1234»를 입력하세요 | 비밀번호는 «고양이1234» 이고 아이디는 mina
비밀번호는 «고양이1234» (소문자). | 비밀번호는 «고양이1234»(소문자) | <b>비밀번호는 «고양이1234»</b> | 비밀번호는 «고양이1234», 꼭 외워 두세요 | 비밀번호는 «봄날2026», 아이디는 mina예요 | 비밀번호는 «한글1234»입니다
비밀번호는 «치약1234»예요 | 비밀번호는 «고양이1234»이며 매달 바꿔요 | 비밀번호는 «가123!»
`.trim().split(/ \| |\n/), "token: «노트북4567»\n다음 줄은 그대로", "비밀번호는 `«김치1212»`입니다", "비밀번호는 «고양이1234»,\n아이디는 mina", "- 비밀번호: «고양이1234»\n- 아이디: mina", "비밀번호는 «고양이1234»\r\n아이디는 mina"];

const everyday = `
비밀번호는 12월에 바꿔요 | 비밀번호는 지난주에 3번 바꿨어요 | 비밀번호는 2026년에 바꿔요 | 비밀번호는 2026년 1월 3일에 바꿔요 | 비밀번호는 다음 주 월요일에 바꿔요 | 비밀번호가 3개월 만에 바뀌었어요 | 비밀번호는 올해 안에 바꿔야 해요
비밀번호는 오후 3시에 바꿔요 | 비밀번호는 오전 9시 30분에 확인해요 | 비밀번호는 10시 30분에 바꿔요 | 비밀번호는 10:30에 바꿔요 | 비밀번호는 9~10시에 바꿔요 | 비밀번호는 10~12월에 바꿔요 | 비밀번호는 12/28에 바꿔요
비밀번호는 12/28까지 바꾸세요 | 비밀번호는 2026-12-28까지 유효해요 | 비밀번호는 2026.12.28부터 달라져요 | 비밀번호는 12.28에 만료돼요 | 비밀번호가 2026/12/28에 만료됩니다 | 비밀번호는 자정 전에 바꿔요
비밀번호가 아침 7시에 바뀌었어요 | 비밀번호는 매일 저녁 8시에 확인해요 | 비밀번호는 밤 11시 반에 바꿔요 | 비밀번호는 90일마다 바꿔요 | 비밀번호는 90일이 지나면 만료돼요 | 비밀번호는 180일 동안 그대로예요 | 비밀번호는 3층에 있어요
비밀번호는 12층 회의실에 있어요 | 비밀번호는 지하 2층에 보관해요 | 비밀번호는 5층과 6층 사이에 있어요 | 비밀번호는 1층 안내소에 있어요 | 비밀번호는 301호에 있어요 | 비밀번호는 1204호에 있어요 | 비밀번호는 1204호실 문에 붙어 있어요
비밀번호는 별관301호에 있어요 | 비밀번호는 본관1204호에 적혀 있어요 | 비밀번호는 별관 301호 옆에 있어요 | 비밀번호는 회의실 302에 있어요 | 비밀번호는 회의실302 문에 붙어 있어요 | 비밀번호는 7호실 문에 붙어 있어요
비밀번호는 옆방 45번에 있어요 | 비밀번호가 210호로 바뀌었어요 | 비밀번호는 101동 1204호와 같아요 | 비밀번호는 5000원이에요 | 비밀번호는 만 원짜리예요 | 비밀번호는 12,000원이에요 | 비밀번호는 오천 원이에요 | 비밀번호는 99,000원어치예요
비밀번호는 약5000원이 들어요 | 비밀번호는 매달1000원씩 내요 | 비밀번호는 3천 원으로 샀어요 | 비밀번호는 하루에 3번 바꿔요 | 비밀번호는 세 번 바꿨어요 | 비밀번호는 올해 2번째예요 | 비밀번호는 모두 5개예요 | 비밀번호는 100번 만에 맞혔어요
비밀번호는 1000번 바꿨어요 | 비밀번호가 1000개 넘게 유출됐어요 | 비밀번호가 3000건 유출됐어요 | 비밀번호가 1200만 개 유출됐어요 | 비밀번호가 1200만개 넘게 나왔어요 | 비밀번호는 1000명이 같이 써요 | 비밀번호는 총1000개예요
비밀번호는 8자 이상이에요 | 비밀번호는 8~16자로 만드세요 | 비밀번호는 8~16자입니다 | 비밀번호는 8-20자 사이예요 | 비밀번호는 최소 8자, 최대 100자예요 | 비밀번호는 최대100자까지예요 | 비밀번호는 최대100 최소8이에요 | 비밀번호는 4자리예요
비밀번호는 6자리 숫자예요 | 비밀번호는 영문+숫자 조합이에요 | 비밀번호는 영문+숫자+특수문자 조합이에요 | 비밀번호는 영문/숫자/기호를 섞어요 | 비밀번호는 100% 안전하게 보관돼요 | 비밀번호는 안전도100%예요 | 비밀번호는 뭐예요??? | 비밀번호는 뭐예요?
비밀번호가 뭐야??? | 비밀번호가 뭐였더라??? | 비밀번호는 바꿨어요!!! | 비밀번호가 틀려요!!!! | 비밀번호는 없어요~~~ | 비밀번호는 좋아요^^^ | 비밀번호는 몰라요ㅋㅋㅋ | 비밀번호는 필수*** | ***비밀번호는 필수***
비밀번호는 **절대** 알려주지 마세요 | 비밀번호는 뭐지?!?! | 비밀번호가 맞나요?!? | 비밀번호는 1588-1234로 문의하세요 | 비밀번호는 010-1234-5678로 전화 주세요 | 비밀번호는 010-1234-5678에 문자로 물어보세요
비밀번호는 고객센터 1588-1234로 물어보세요 | 비밀번호는 고객센터1588-1234로 문의하세요 | 비밀번호는 콜센터114로 물어보세요 | 비밀번호는 고객센터114에 물어보세요 | 비밀번호는 내선1234로 문의하세요 | 비밀번호는 내선 1234번으로 전화하세요
비밀번호는 오피스365에서 바꿔요 | 비밀번호는 오피스365 설정에서 바꿔요 | 비밀번호는 오피스365 계정이랑 같아요 | 비밀번호는 마이크로소프트365 관리 센터에서 바꿔요 | 비밀번호는 한글2022에서 걸어요 | 비밀번호는 한글2022 문서에 걸어 뒀어요
비밀번호는 엑셀2019 파일에 걸려 있어요 | 비밀번호는 별관301, 302에 붙어 있어요 | 비밀번호는 한글2022, 엑셀2019 문서에 걸어요 | 비밀번호는 카페24에서 바꿔요 | 비밀번호는 윈도우11에서 바꿔요 | 비밀번호는 버스402번 정류장에서 알려 줄게요
비밀번호는 민수에게 물어보세요 | 비밀번호는 회의 끝나고 알려 줄게요 | 비밀번호 변경은 1000원이에요 | 비밀번호 오류1004가 떠요 | 비밀번호 규칙1234를 읽어 주세요 | 비밀번호를 5번 틀리면 30분 동안 잠겨요
비밀번호를 2026년 12월 28일에 바꿨어요 | 비밀번호 찾기는 1588-0000으로 전화하세요 | 비밀번호 없이도 3,000원까지 결제돼요 | 비밀번호: 다음에 정해요 | 비밀번호: 아직 없음 | 비밀번호: 8자 이상 | 비밀번호: 오피스365 계정과 같음
비밀번호: 301호 안내문 참고 | password: 고양이 사진으로 바꿔요 | password: 내일 아침에 바꿔요 | password: 12월에 바꿔요 | password: 별관301호에 있어요 | password: 뭐예요??? | token: 한글 이름으로 바꿔요
token: 내일 오후에 바꿔요 | token: 90일 뒤에 만료돼요 | token: 최대4096 | token: 약1200 | token: 하루1000개 | token: 총15000개 썼어요 | token: 사용량이 100%예요
오늘 회의는 3시 30분, 별관301호예요 | 점심값은 12,000원이고 커피는 4,500원이에요 | 제 번호는 010-1234-5678이에요 | 택배는 12월 28일에 도착해요 | 고양이1234 사진을 올렸어요 | 사과100개랑 배200개 주문했어요
지난달 매출은 1억2000만 원이에요 | 버스 402번이 10분 뒤에 와요 | 주문번호는 고양이1234예요 | 회의실 예약번호는 가1234입니다 | 환율은 1달러에 1,380원이에요 | 오늘 기온은 -5도, 내일은 12도예요 | 전화는 02-123-4567로 주세요
이번 달 요금은 33,000원이고 다음 달은 29,000원이에요 | 서울에서 부산까지 325km예요 | 2026년 12월 28일 오전 10시에 만나요 | 마감은 12/31 18:00이에요 | 버전 1.0.357에서 고쳤어요 | 인원은 1,204명, 객실은 301개예요
책 3권에 45,000원 냈어요 | 비밀번호는 특수문자!@#$%^&*를 포함해야 해요 | 비밀번호는 특수문자!@#$%^&* 포함이에요 | 비밀번호는 특수문자(!@#$%^&*)를 포함해야 합니다 | 비밀번호는 특수문자!@#를 하나 넣으세요
비밀번호는 오피스365, 구글 둘 다 바꿨어요 | 비밀번호는 오피스365 (회사 계정) 설정에서 바꿔요 | 비밀번호는 오피스365 / 구글 / 네이버 모두 바꿨어요 | 비밀번호는 한글2022 / 엑셀2019에서 걸어요 | 비밀번호는 한컴오피스2022를 써서 걸어요
비밀번호는 별관301 (3층) 게시판에 있어요 | 비밀번호는 별관301, 본관 204호에 있어요 | 비밀번호는 오피스365 다 바꿨어요 | 비밀번호는 콜센터114로 하세요 | 비밀번호는 편의점365 맞은편에서 알려 줘요 | 비밀번호는 영문4+숫자4로 만드세요
비밀번호는 영문10+숫자5로 만드세요 | 비밀번호는 주1~2회 바꿔요 | 비밀번호는 월100~200번 바뀌어요 | 비밀번호가 맞으면 200, 틀리면 401을 돌려줘요 | 비밀번호가 틀리면 401 오류가 나요 | 비밀번호는 제1234호 문서에 있어요
비밀번호는 국번 없이 1330으로 물어보세요 | 비밀번호는 모르겠어요^^;; | 비밀번호가 뭐지@_@ | 비밀번호는 이슈#123에서 고쳤어요 | 비밀번호는 아이폰15, 갤럭시24 둘 다 같아요 | 비밀번호는 2,000,000원짜리 금고에 있어요
비밀번호는 02-123-4567번으로 전화하세요 | 비밀번호는 010-1234-5678 로 문자 주세요 | 비밀번호는 12/28 오후 3시에 바꿔요 | 비밀번호는 2026-12-28 이후로 바뀌어요 | 비밀번호는 12/28(월)에 바꿔요
비밀번호는 2026.12.28 기준이에요 | 비밀번호는 1000번 넘게 틀렸어요 | 비밀번호는 1000번이나 틀렸어요 | 비밀번호는 1000일 동안 그대로예요 | 비밀번호는 3600초마다 바뀌어요 | 비밀번호는 1000회 틀리면 잠겨요
비밀번호는 2048비트 키로 암호화돼요 | 비밀번호가 1000여 개 나왔어요 | 비밀번호는 하루에 1200명이 바꿔요 | 비밀번호: 영문, 숫자, 특수문자!@# 중 둘 이상 | password: 매달1000원씩 내요 | password: 오피스365에서 바꿔요
token: 하루10000개까지예요 | token: 오피스365 계정으로 받아요 | The password changes every 90 days | The password is 90 days old | The password was changed on 12/28
The password expires in December 2026 | The password is stored in 1Password | password: in December it changes | password: it changes monthly
password: ask me next time | password: never written down | password: is on the small note | password: check with me first
password: from the old book | password: it was changed today | password: at least 8 characters, 1 number | password: leave blank for now
token: expires next month | token: from last week | token: it lasts 90 days | token: was changed this morning | token: in the small vault
token: ask the host first | token: it is 90 days old | token: never leaves here | The token budget is 200,000 per day | We used 1,000 tokens for $0.50
Your order of $1,000 ships on 12/28 | Call 010-1234-5678 before 6 pm | Call +82 2-123-4567 or 1588-1234 | The meeting is at 10:30 on floor 12
Room 1204 is booked from 9:00 to 11:30 | Lunch was 12,000 won and coffee 4,500 won | The invoice is due on 2026-12-31 | Version 1.0.357 fixed it
It rained 35% of the days in 2026 | The bus 402 comes in 10 minutes | We sold 1,204 tickets at $25 each | The flight KE123 leaves at 07:45
The code is ready in 5 minutes | Exit code 1 after 300 seconds | Our address is 123 Main Street, Suite 400 | The price went from $19.99 to $24.99
Reply by 5 pm, or call extension 1234 | There are 365 days in a year | Office 365 costs $12.50 a user | The test ran 1,220 cases in 14 files
Section 3.2.1 is on page 45 | The wifi is slow after 8 pm | We need 3 chairs, 2 tables and 1 lamp | Gate 12 closes 15 minutes before 18:20
He is 34 years old and 178 cm tall | Mix 200 g of flour with 120 ml of water | The score was 3-2 after 90 minutes | Send $250 to the shop by Friday
My train is at 6:05, track 7 | The house has 4 rooms on 2 floors
`.trim().split(/ \| |\n/);

const streamed = (text: string) => {
  const masker = new StreamSecretMasker();
  return [...text].map((char) => masker.push(char)).join("") + masker.flush();
};

describe("prose secrets and room codes in room memory", () => {
  it.each(secrets)("masks %s", (text, secret) => {
    const expected = text.replace(secret, `«redacted ${secret.length} chars»`);
    expect(redactRoomMemory(text)).toBe(expected);
    expect(redactRoomMemory(expected)).toBe(expected);
  });

  it.each(["PLEASE", "THANKS", "234567"])("masks %s only when stored as a standalone code", (text) => {
    expect(redactRoomMemory(text)).toBe("«redacted 6 chars»");
    expect(redactRoomMemory(`They wrote ${text}`)).toBe(`They wrote ${text}`);
    expect(redactSecretsInText(text)).toBe(text);
    expect(streamed(text)).toBe(text);
  });

  it.each(ordinary)("preserves %s", (text) => {
    expect(redactRoomMemory(text)).toBe(text);
  });
});

describe("a password in Hangul", () => {
  it.each(korean)("masks %s", (marked) => {
    const text = marked.replace(/[«»]/g, "");
    const expected = marked.replace(/«(.+)»/, (_m, secret: string) => `«redacted ${secret.length} chars»`);
    for (const mask of [redactRoomMemory, redactSecretsInText, redactLogText]) {
      expect(mask(text)).toBe(expected);
      expect(mask(expected)).toBe(expected);
    }
  });

  it.each(["4471입니다", "1234번이에요", "1234일 거예요", "1234만 기억나요", "010-1234-5678이에요"])("still masks 비밀번호는 %s", (told) => {
    expect(redactRoomMemory(`비밀번호는 ${told}`)).toMatch(/^비밀번호는 «redacted \d+ chars»[가-힣]/);
  });

  it(`leaves ${everyday.length} everyday sentences alone`, () => {
    const said = everyday.flatMap((text) => [text, `${text}.`, `안내: ${text}\n다음 줄`]);
    expect(said.map(redactRoomMemory)).toEqual(said);
    expect(said.map(redactSecretsInText)).toEqual(said);
    expect(said.map(redactLogText)).toEqual(said);
    expect(said.map(streamed)).toEqual(said);
  });

  it("leaves a live piece that stops before the word that counts", () => {
    const piece = { type: "content.delta", delta: "비밀번호는 매달1000" };
    expect(redactSecrets(piece)).toEqual(piece);
    expect(redactLog(piece)).toEqual(piece);
    expect(redactLog({ type: "turn.started", input: "비밀번호는 고양이1234" })).toEqual({ type: "turn.started", input: "비밀번호는 «redacted 7 chars»" });
  });
});

describe("ordinary bot text", () => {
  it.each(walker)("passes %s through unchanged", (text) => {
    expect(redactSecretsInText(text)).toBe(text);
    expect(streamed(text)).toBe(text);
    for (let split = 1; split < text.length; split++) {
      const masker = new StreamSecretMasker();
      expect(masker.push(text.slice(0, split)) + masker.push(text.slice(split)) + masker.flush(), `split ${split}`).toBe(text);
    }
  });
});
